"""An activating write records the version it replaced (kv#77), against a real Redis.

write_secret(activate=True) reads the previous activation pointer inside WRITE_VERSION_LUA,
in the same script that moves it, and its secret_activate carries that version as
prior_active_version — omitted when nothing was active, as on activate_secret. The fake in
_fake_redis.py re-implements the script in Python, so the atomicity is proven here, on the
script that ships, by racing an activate against every command of the write. The CLI and
the runner run as the installed console scripts.
"""

from __future__ import annotations

import asyncio
import json
import secrets
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
import redis.asyncio as redis

from tests.integration._docker_lane import REQUIRE_REDIS_ENV, lane_unavailable, require_docker
from tests.integration.test_real_redis_contracts import REDIS_IMAGE, _wait_for_redis_ready
from tests.integration.test_real_redis_deactivate import (
    _console,
    _console_env,
    _dev_home,
    _InterleavingClient,
)
from wm_runtime_vault.bootstrap import BATCH_BOOTSTRAP_PRINCIPAL_ENV, RUNNER_PROVENANCE_ENV
from wm_runtime_vault.store import RuntimeVaultStore, vault_audit_stream_key

KEY_PREFIX = "wmahtest"
STREAM_KEY = vault_audit_stream_key(KEY_PREFIX)
PATH = "dev/wmah-demo/API_TOKEN"
NEVER_ACTIVATED_PATH = "dev/wmah-demo/NEVER_ACTIVATED"
NEW_PATH = "dev/wmah-demo/NEVER_WRITTEN"
VALUE_V1 = "CANARY-write-activate-v1"
VALUE_V2 = "CANARY-write-activate-v2"
VALUE_V3 = "CANARY-write-activate-v3"
ACTOR = "alice"
RACER = "racer"

PASSWORDS = {
    # Harness only: flush between tests, read the whole keyspace and the stream.
    "rv_root": "rv_root_write_activate_pw",
    # The admin app's shape: vault keys and the audit stream.
    "rv_admin": "rv_admin_write_activate_pw",
    # The runner: ACL WHOAMI must name the principal it is told to expect.
    "rv_batch": "rv_batch_write_activate_pw",
}
ACL_LINES = [
    "user default off",
    f"user rv_root on >{PASSWORDS['rv_root']} ~* &* +@all",
    f"user rv_admin on >{PASSWORDS['rv_admin']} ~{KEY_PREFIX}:runtime_vault:* ~{STREAM_KEY} +@all",
    f"user rv_batch on >{PASSWORDS['rv_batch']} ~* &* +@all",
]


def _docker(*args: str, check: bool = False) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["docker", *args], capture_output=True, text=True, check=check)


@pytest.fixture(scope="module")
def write_activate_redis(tmp_path_factory: pytest.TempPathFactory) -> Iterator[dict[str, str]]:
    require_docker(require_env=REQUIRE_REDIS_ENV, purpose="real Redis write-activate tests")
    # A subdirectory, not mktemp's own (mode 0700): the server in the container runs as
    # another uid and must be able to read its config.
    config_dir = tmp_path_factory.mktemp("write-activate-redis") / "conf"
    config_dir.mkdir()
    (config_dir / "redis.conf").write_text(
        "\n".join(
            [
                "port 6379",
                "bind 0.0.0.0",
                "protected-mode no",
                "aclfile /usr/local/etc/redis/users.acl",
            ]
        ),
        encoding="utf-8",
    )
    (config_dir / "users.acl").write_text("\n".join(ACL_LINES), encoding="utf-8")
    result = _docker(
        "run", "--rm", "-d", "-p", "127.0.0.1::6379",
        "-v", f"{config_dir}:/usr/local/etc/redis:ro",
        REDIS_IMAGE, "redis-server", "/usr/local/etc/redis/redis.conf",
    )
    if result.returncode != 0:
        lane_unavailable(
            f"failed to start Redis docker container: {result.stderr.strip()}",
            require_env=REQUIRE_REDIS_ENV,
        )
    container_id = result.stdout.strip()
    try:
        port = _docker("port", container_id, "6379/tcp", check=True).stdout.strip().rsplit(":", 1)[1]
        urls = {user: f"redis://{user}:{pw}@127.0.0.1:{port}/0" for user, pw in PASSWORDS.items()}
        _wait_for_redis_ready(urls["rv_root"])
        yield urls
    finally:
        # -v: the image declares VOLUME /data, and rm -f alone leaves that volume behind (#94).
        _docker("rm", "-f", "-v", container_id)


@pytest.fixture
def urls(write_activate_redis: dict[str, str]) -> dict[str, str]:
    asyncio.run(_flush(write_activate_redis["rv_root"]))
    return write_activate_redis


@pytest.fixture
def master_key() -> bytes:
    return secrets.token_bytes(32)


async def _flush(root_url: str) -> None:
    root = redis.from_url(root_url, decode_responses=True)
    try:
        await root.flushall()
    finally:
        await root.aclose()


async def _seed(url: str, master_key: bytes) -> None:
    """PATH holds rv_v1 (active) and rv_v2; NEVER_ACTIVATED_PATH holds one version that was
    never activated; NEW_PATH holds nothing."""
    client = redis.from_url(url, decode_responses=True)
    try:
        store = RuntimeVaultStore(client, key_prefix=KEY_PREFIX, master_key=master_key)
        for version, value, activate in (("rv_v1", VALUE_V1, True), ("rv_v2", VALUE_V2, False)):
            await store.write_secret(
                path=PATH, value=value, env="dev", service="wmah-demo",
                secret_name="API_TOKEN", version=version, activate=activate, actor="seed",
            )
        await store.write_secret(
            path=NEVER_ACTIVATED_PATH, value="CANARY-never-activated", env="dev",
            service="wmah-demo", secret_name="NEVER_ACTIVATED", version="rv_n1", actor="seed",
        )
    finally:
        await client.aclose()


async def _entries(root: Any) -> list[dict[str, str]]:
    return [fields for _id, fields in await root.xrange(STREAM_KEY)]


async def _write(store: RuntimeVaultStore, path: str, version: str, value: str) -> None:
    env, service, name = path.split("/")
    await store.write_secret(
        path=path, value=value, env=env, service=service, secret_name=name,
        version=version, activate=True, actor=ACTOR,
    )


# --- the audit record --------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("path", "replaced"),
    [(PATH, "rv_v1"), (NEVER_ACTIVATED_PATH, None), (NEW_PATH, None)],
    ids=["replaces-active", "versions-but-none-active", "new-path"],
)
def test_an_activating_write_names_the_version_it_replaced(
    urls: dict[str, str], master_key: bytes, path: str, replaced: str | None
) -> None:
    async def scenario() -> None:
        await _seed(urls["rv_admin"], master_key)
        root = redis.from_url(urls["rv_root"], decode_responses=True)
        admin = redis.from_url(urls["rv_admin"], decode_responses=True)
        try:
            store = RuntimeVaultStore(
                admin, key_prefix=KEY_PREFIX, master_key=master_key, provenance="admin_ui"
            )
            mark = len(await _entries(root))

            await _write(store, path, "rv_v3", VALUE_V3)

            new = (await _entries(root))[mark:]
            assert [e["event_type"] for e in new] == ["secret_write", "secret_activate"], new
            write, activate = new
            assert (activate["secret_path"], activate["version"], activate["active_version"]) == (
                path, "rv_v3", "rv_v3"
            )
            assert (activate["actor"], activate["provenance"], activate["outcome"]) == (
                ACTOR, "admin_ui", "ok"
            )
            if replaced is None:
                # Nothing was active: omitted, not "" — the same as activate_secret.
                assert "prior_active_version" not in activate
            else:
                assert activate["prior_active_version"] == replaced
            # The prior belongs to the activation; the write's own entry keeps its shape.
            assert "prior_active_version" not in write
            assert write["active_version"] == "rv_v3"
            pointer = await store.get_activation(path)
            assert pointer is not None and pointer.version == "rv_v3"
            assert (await store.read_latest(path)).value == VALUE_V3
            for entry in new:
                for value in entry.values():
                    assert all(v not in value for v in (VALUE_V1, VALUE_V2, VALUE_V3))
        finally:
            await admin.aclose()
            await root.aclose()

    asyncio.run(scenario())


def test_a_racing_activate_never_makes_the_record_name_a_version_it_did_not_replace(
    urls: dict[str, str], master_key: bytes
) -> None:
    """At every command boundary of write_secret(activate=True), another client activates rv_v2.

    Whichever side wins, each record must name what that call actually replaced. If rv_v3 is
    active afterwards, the racing activate landed first: it replaced rv_v1 and the write
    replaced rv_v2. If rv_v2 is active afterwards, the write landed first: it replaced rv_v1
    and the racer replaced rv_v3. A read of the pointer that is not atomic with moving it
    records rv_v1 for the write in the first case — the version that was already replaced.
    """

    async def attempt(before_command: int | None) -> tuple[list[str], str]:
        await _flush(urls["rv_root"])
        await _seed(urls["rv_admin"], master_key)
        root = redis.from_url(urls["rv_root"], decode_responses=True)
        admin = redis.from_url(urls["rv_admin"], decode_responses=True)
        racer = redis.from_url(urls["rv_admin"], decode_responses=True)
        try:
            racing_store = RuntimeVaultStore(racer, key_prefix=KEY_PREFIX, master_key=master_key)

            async def racing_activate() -> None:
                await racing_store.activate_secret(PATH, "rv_v2", actor=RACER)

            client = _InterleavingClient(
                admin, before_command=before_command, interleave=racing_activate
            )
            store = RuntimeVaultStore(client, key_prefix=KEY_PREFIX, master_key=master_key)
            mark = len(await _entries(root))

            await _write(store, PATH, "rv_v3", VALUE_V3)
            # Taken now: the reads below must not count as commands of write_secret.
            sent, interleaved = list(client.commands), client.interleaved

            new = (await _entries(root))[mark:]
            activations = {
                e["actor"]: e for e in new if e["event_type"] == "secret_activate"
            }
            pointer = await racing_store.get_activation(PATH)
            assert pointer is not None
            if not interleaved:
                assert set(activations) == {ACTOR}
                assert pointer.version == "rv_v3"
                assert activations[ACTOR]["prior_active_version"] == "rv_v1"
                return sent, "alone"
            assert set(activations) == {ACTOR, RACER}, (before_command, new)
            if pointer.version == "rv_v3":
                order, written, raced = "racer-first", "rv_v2", "rv_v1"
            else:
                assert pointer.version == "rv_v2", (before_command, sent)
                order, written, raced = "write-first", "rv_v1", "rv_v3"
            assert activations[ACTOR]["prior_active_version"] == written, (before_command, sent)
            assert activations[RACER]["prior_active_version"] == raced, (before_command, sent)
            return sent, order
        finally:
            await racer.aclose()
            await admin.aclose()
            await root.aclose()

    async def scenario() -> None:
        commands, _ = await attempt(None)
        assert commands, "write_secret sent no command at all"
        orders = set()
        for before_command in range(len(commands)):
            _, order = await attempt(before_command)
            assert order != "alone", f"the racing activate never ran before command {before_command}"
            orders.add(order)
        # Both branches above ran: a race that only ever lands after the write would never
        # exercise the case a non-atomic read gets wrong.
        assert orders == {"racer-first", "write-first"}, orders

    asyncio.run(scenario())


# --- the installed console scripts --------------------------------------------------------------


def test_the_cli_write_activate_records_the_replaced_version_and_the_runner_reads_the_new_value(
    urls: dict[str, str], master_key: bytes, tmp_path: Path
) -> None:
    asyncio.run(_seed(urls["rv_admin"], master_key))
    home = _dev_home(tmp_path, master_key)

    async def entries() -> list[dict[str, str]]:
        root = redis.from_url(urls["rv_root"], decode_responses=True)
        try:
            return await _entries(root)
        finally:
            await root.aclose()

    before = asyncio.run(entries())
    written = _console(
        "wmah-secret",
        "--dev-key", "--redis-key-prefix", KEY_PREFIX, "--actor", "carol",
        "write", PATH, "--version", "rv_v3", "--activate", "--value-env", "NEW_API_TOKEN",
        env=_console_env(home, urls["rv_admin"], {"NEW_API_TOKEN": VALUE_V3}),
    )
    assert written.returncode == 0, written.stderr
    assert VALUE_V3 not in written.stdout
    output = json.loads(written.stdout)
    assert output["path"] == PATH
    assert (output["secret_version"]["version"], output["secret_version"]["is_active"]) == ("rv_v3", True)
    new = asyncio.run(entries())[len(before):]
    assert [e["event_type"] for e in new] == ["secret_write", "secret_activate"]
    assert new[1]["prior_active_version"] == "rv_v1"
    assert new[1]["actor"] == "carol"
    # The CLI stamps no provenance, as for its other mutations.
    assert "provenance" not in new[1]

    manifest = tmp_path / "write-activate.manifest.yaml"
    manifest.write_text(f"API_TOKEN:\n  path: {PATH}\n", encoding="utf-8")
    run = _console(
        "wmah-secret-run",
        "--dev-key", "--redis-key-prefix", KEY_PREFIX, "--manifest", str(manifest), "--",
        sys.executable, "-c", "import os, sys; sys.stdout.write(os.environ['API_TOKEN'])",
        env=_console_env(
            home,
            urls["rv_batch"],
            {RUNNER_PROVENANCE_ENV: "batch_bootstrap", BATCH_BOOTSTRAP_PRINCIPAL_ENV: "rv_batch"},
        ),
    )
    assert (run.returncode, run.stdout) == (0, VALUE_V3), run.stderr
