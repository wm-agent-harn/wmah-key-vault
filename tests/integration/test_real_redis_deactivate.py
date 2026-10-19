"""Switching a path off (kv#90) against a real Redis (docker-gated).

deactivate_secret removes the activation pointer through DEACTIVATE_SECRET_LUA. The fake in
_fake_redis.py re-implements that script in Python, so everything this issue promises is
proven here, on the script that ships: the path lands in the existing no-active-version
state with every version intact, activate turns it back on, one secret_deactivate names
the version the script actually removed even when an activate races it, and a refusal
writes nothing. The runner and both CLI names run as the installed console scripts.
"""

from __future__ import annotations

import asyncio
import json
import os
import secrets
import subprocess
import sys
from collections.abc import Awaitable, Callable, Iterator
from pathlib import Path
from typing import Any

import pytest
import redis.asyncio as redis

from tests.integration._docker_lane import REQUIRE_REDIS_ENV, lane_unavailable, require_docker
from tests.integration.test_real_redis_contracts import REDIS_IMAGE, _wait_for_redis_ready
from wm_runtime_vault.bootstrap import BATCH_BOOTSTRAP_PRINCIPAL_ENV, RUNNER_PROVENANCE_ENV
from wm_runtime_vault.master_key import DEV_ONLY_MASTER_KEY_FILE_NAME, DEV_ONLY_MASTER_KEY_SUBDIR
from wm_runtime_vault.models import (
    RuntimeVaultMasterKeyRequiredError,
    RuntimeVaultNoActiveVersionError,
    RuntimeVaultNotFoundError,
)
from wm_runtime_vault.redis_client import REDIS_URL_ENV
from wm_runtime_vault.store import RuntimeVaultStore, vault_audit_stream_key

KEY_PREFIX = "wmahtest"
STREAM_KEY = vault_audit_stream_key(KEY_PREFIX)
PATH = "dev/wmah-demo/API_TOKEN"
NEVER_ACTIVATED_PATH = "dev/wmah-demo/NEVER_ACTIVATED"
ABSENT_PATH = "dev/wmah-demo/NEVER_WRITTEN"
VALUE_V1 = "CANARY-deactivate-v1"
VALUE_V2 = "CANARY-deactivate-v2"
ACTOR = "alice"
RACER = "racer"
RUN_TIMEOUT_SECONDS = 60.0

PASSWORDS = {
    # Harness only: flush between tests, read the whole keyspace and the stream.
    "rv_root": "rv_root_deactivate_pw",
    # The admin app's shape: vault keys and the audit stream.
    "rv_admin": "rv_admin_deactivate_pw",
    # The runner: ACL WHOAMI must name the principal it is told to expect.
    "rv_batch": "rv_batch_deactivate_pw",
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
def deactivate_redis(tmp_path_factory: pytest.TempPathFactory) -> Iterator[dict[str, str]]:
    require_docker(require_env=REQUIRE_REDIS_ENV, purpose="real Redis deactivate tests")
    # A subdirectory, not mktemp's own (mode 0700): the server in the container runs as
    # another uid and must be able to read its config.
    config_dir = tmp_path_factory.mktemp("deactivate-redis") / "conf"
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
        _docker("rm", "-f", "-v", container_id)


@pytest.fixture
def urls(deactivate_redis: dict[str, str]) -> dict[str, str]:
    asyncio.run(_flush(deactivate_redis["rv_root"]))
    return deactivate_redis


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
    """PATH holds rv_v1 and rv_v2 with rv_v1 active; NEVER_ACTIVATED_PATH holds one version
    that was never activated — the state a deactivated path must end up in."""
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


async def _keyspace(root: Any) -> dict[str, Any]:
    """Every key in the server, with its contents: what "nothing was written" is checked on."""
    state: dict[str, Any] = {}
    async for key in root.scan_iter(match="*"):
        kind = await root.type(key)
        if kind == "hash":
            state[key] = ("hash", await root.hgetall(key))
        elif kind == "set":
            state[key] = ("set", sorted(await root.smembers(key)))
        elif kind == "stream":
            state[key] = ("stream", await root.xrange(key))
        else:
            state[key] = (kind, await root.dump(key))
    return state


async def _entries(root: Any) -> list[tuple[str, dict[str, str]]]:
    return list(await root.xrange(STREAM_KEY))


def _run(
    urls: dict[str, str],
    master_key: bytes,
    body: Callable[[Any, Any], Awaitable[None]],
) -> None:
    """Seed, then run body(root, admin) with both clients closed afterwards."""

    async def scenario() -> None:
        await _seed(urls["rv_admin"], master_key)
        root = redis.from_url(urls["rv_root"], decode_responses=True)
        admin = redis.from_url(urls["rv_admin"], decode_responses=True)
        try:
            await body(root, admin)
        finally:
            await admin.aclose()
            await root.aclose()

    asyncio.run(scenario())


# --- the state it lands in, and the way back --------------------------------------------------


def test_deactivate_lands_in_the_no_active_version_state_and_keeps_every_version(
    urls: dict[str, str], master_key: bytes
) -> None:
    async def body(root: Any, admin: Any) -> None:
        store = RuntimeVaultStore(admin, key_prefix=KEY_PREFIX, master_key=master_key)
        activation_key = store.activation_key(PATH)
        before = await _keyspace(root)
        assert activation_key in before, "precondition: PATH has an activation pointer"
        assert await store.resolution_status(PATH) == "ok"

        deactivation = await store.deactivate_secret(PATH, actor=ACTOR)

        assert deactivation.path == PATH
        assert deactivation.prior_active_version == "rv_v1"
        # The same state a write without activation leaves, by the same predicates.
        assert await store.resolution_status(PATH) == "no_active_version"
        assert await store.resolution_status(NEVER_ACTIVATED_PATH) == "no_active_version"
        assert await store.get_activation(PATH) is None
        with pytest.raises(RuntimeVaultNoActiveVersionError):
            await store.read_latest(PATH)
        # Only the pointer went: every version hash (envelope included), the versions set,
        # the meta and the path index are byte-for-byte what they were.
        after = await _keyspace(root)
        removed = {key for key in before if key not in after}
        assert removed == {activation_key}
        for key, value in after.items():
            if key != STREAM_KEY:
                assert before[key] == value, key
        versions = await store.list_secret_versions(
            env="dev", service="wmah-demo", secret_name="API_TOKEN"
        )
        assert [(v.version, v.is_active) for v in versions] == [("rv_v1", False), ("rv_v2", False)]
        # Pinned reads still decrypt: nothing about a version changed.
        assert (await store.read_version(PATH, "rv_v1")).value == VALUE_V1
        assert (await store.read_version(PATH, "rv_v2")).value == VALUE_V2

    _run(urls, master_key, body)


def test_activate_turns_a_deactivated_path_back_on_with_the_same_value(
    urls: dict[str, str], master_key: bytes
) -> None:
    async def body(root: Any, admin: Any) -> None:
        store = RuntimeVaultStore(admin, key_prefix=KEY_PREFIX, master_key=master_key)
        before_value = (await store.read_latest(PATH)).value
        assert before_value == VALUE_V1

        await store.deactivate_secret(PATH, actor=ACTOR)
        reactivated = await store.activate_secret(PATH, "rv_v1", actor=ACTOR)

        assert reactivated.version == "rv_v1"
        assert await store.resolution_status(PATH) == "ok"
        assert (await store.read_latest(PATH)).value == before_value
        activations = [
            fields for _id, fields in await _entries(root)
            if fields["event_type"] == "secret_activate" and fields.get("actor") == ACTOR
        ]
        # Turning it back on is an ordinary activate: nothing was active, so no prior.
        assert len(activations) == 1 and "prior_active_version" not in activations[0]

    _run(urls, master_key, body)


# --- the audit record --------------------------------------------------------------------------


def test_one_secret_deactivate_names_the_version_it_switched_off(
    urls: dict[str, str], master_key: bytes
) -> None:
    async def body(root: Any, admin: Any) -> None:
        store = RuntimeVaultStore(
            admin, key_prefix=KEY_PREFIX, master_key=master_key, provenance="admin_ui"
        )
        mark = len(await _entries(root))

        await store.deactivate_secret(PATH, actor=ACTOR)

        new = [fields for _id, fields in (await _entries(root))[mark:]]
        assert len(new) == 1, new
        entry = new[0]
        assert entry["event_type"] == "secret_deactivate"
        assert entry["secret_path"] == PATH
        assert entry["prior_active_version"] == "rv_v1"
        assert entry["actor"] == ACTOR
        assert entry["provenance"] == "admin_ui"
        assert entry["outcome"] == "ok"
        assert entry["can_decrypt"] == "true"
        # The post-state is "nothing active": no active_version, and no version at all.
        assert "active_version" not in entry and "version" not in entry
        for value in entry.values():
            assert VALUE_V1 not in value and VALUE_V2 not in value

    _run(urls, master_key, body)


class _InterleavingClient:
    """A real redis-py client that lets another client act once, just before its Nth command.

    Every command the store sends goes to Redis unchanged; only the moment is chosen. Each
    command boundary of deactivate_secret is a point at which a racing activate can land,
    and the test below tries every one of them.
    """

    def __init__(self, inner: Any, *, before_command: int | None, interleave: Callable[[], Awaitable[None]]) -> None:
        self._inner = inner
        self._before_command = before_command
        self._interleave = interleave
        self.commands: list[str] = []
        self.interleaved = False

    def __getattr__(self, name: str) -> Any:
        attribute = getattr(self._inner, name)
        if not callable(attribute):
            return attribute

        async def command(*args: Any, **kwargs: Any) -> Any:
            if len(self.commands) == self._before_command:
                await self._interleave()
                self.interleaved = True
            self.commands.append(name)
            return await attribute(*args, **kwargs)

        return command


def test_a_racing_activate_never_makes_the_record_name_a_version_it_did_not_remove(
    urls: dict[str, str], master_key: bytes
) -> None:
    """At every command boundary of deactivate_secret, another client activates rv_v2.

    Whichever side wins, the record must name what the deactivation actually removed: if
    the pointer is gone afterwards, the racing activate landed first and rv_v2 is what was
    switched off; if rv_v2 is active afterwards, the activate landed after the removal and
    rv_v1 is. A read of the pointer that is not atomic with its removal records rv_v1 in
    the first case — the version that was already replaced.
    """

    async def attempt(before_command: int | None) -> tuple[list[str], bool]:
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

            deactivation = await store.deactivate_secret(PATH, actor=ACTOR)
            # Taken now: the reads below must not count as commands of deactivate_secret.
            sent, interleaved = list(client.commands), client.interleaved

            new = [fields for _id, fields in (await _entries(root))[mark:]]
            recorded = [e for e in new if e["event_type"] == "secret_deactivate"]
            assert len(recorded) == 1, new
            pointer = await racing_store.get_activation(PATH)
            if interleaved:
                raced = [e for e in new if e["event_type"] == "secret_activate"]
                assert [e["actor"] for e in raced] == [RACER]
                removed = "rv_v1" if pointer is not None else "rv_v2"
                if pointer is not None:
                    assert pointer.version == "rv_v2"
            else:
                assert pointer is None
                removed = "rv_v1"
            assert recorded[0]["prior_active_version"] == removed, (before_command, sent)
            assert deactivation.prior_active_version == removed, (before_command, sent)
            return sent, interleaved
        finally:
            await racer.aclose()
            await admin.aclose()
            await root.aclose()

    async def scenario() -> None:
        commands, _ = await attempt(None)
        assert commands, "deactivate_secret sent no command at all"
        for before_command in range(len(commands)):
            _, interleaved = await attempt(before_command)
            assert interleaved, f"the racing activate never ran before command {before_command}"

    asyncio.run(scenario())


# --- refusals write nothing ---------------------------------------------------------------------


@pytest.mark.parametrize(
    ("path", "error"),
    [
        (NEVER_ACTIVATED_PATH, RuntimeVaultNoActiveVersionError),
        (ABSENT_PATH, RuntimeVaultNotFoundError),
    ],
    ids=["already-inactive", "absent"],
)
def test_a_path_with_no_pointer_is_refused_with_nothing_written_or_recorded(
    urls: dict[str, str], master_key: bytes, path: str, error: type[Exception]
) -> None:
    async def body(root: Any, admin: Any) -> None:
        store = RuntimeVaultStore(admin, key_prefix=KEY_PREFIX, master_key=master_key)
        before = await _keyspace(root)

        with pytest.raises(error) as excinfo:
            await store.deactivate_secret(path, actor=ACTOR)

        assert type(excinfo.value) is error
        assert await _keyspace(root) == before

    _run(urls, master_key, body)


def test_a_second_deactivate_is_refused_with_nothing_written_or_recorded(
    urls: dict[str, str], master_key: bytes
) -> None:
    async def body(root: Any, admin: Any) -> None:
        store = RuntimeVaultStore(admin, key_prefix=KEY_PREFIX, master_key=master_key)
        await store.deactivate_secret(PATH, actor=ACTOR)
        before = await _keyspace(root)

        with pytest.raises(RuntimeVaultNoActiveVersionError):
            await store.deactivate_secret(PATH, actor=ACTOR)

        assert await _keyspace(root) == before

    _run(urls, master_key, body)


def test_a_keyless_store_refuses_to_deactivate_with_nothing_written_or_recorded(
    urls: dict[str, str], master_key: bytes
) -> None:
    async def body(root: Any, admin: Any) -> None:
        keyless = RuntimeVaultStore(admin, key_prefix=KEY_PREFIX)
        before = await _keyspace(root)

        with pytest.raises(RuntimeVaultMasterKeyRequiredError):
            await keyless.deactivate_secret(PATH, actor=ACTOR)

        assert await _keyspace(root) == before

    _run(urls, master_key, body)


# --- the installed console scripts --------------------------------------------------------------


def _dev_home(tmp_path: Path, master_key: bytes) -> Path:
    home = tmp_path / "home"
    key_dir = home / DEV_ONLY_MASTER_KEY_SUBDIR
    key_dir.mkdir(parents=True, mode=0o700)
    key_path = key_dir / DEV_ONLY_MASTER_KEY_FILE_NAME
    key_path.write_bytes(master_key)
    key_path.chmod(0o600)
    return home


def _console_env(home: Path, redis_url: str, extra: dict[str, str] | None = None) -> dict[str, str]:
    # Nothing of this host's own WM_RUNTIME_VAULT_* settings leaks in.
    env = {key: value for key, value in os.environ.items() if not key.startswith("WM_RUNTIME_VAULT_")}
    env.update({"HOME": str(home), REDIS_URL_ENV: redis_url})
    env.update(extra or {})
    return env


def _console(name: str, *args: str, env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [str(Path(sys.executable).with_name(name)), *args],
        env=env,
        capture_output=True,
        text=True,
        timeout=RUN_TIMEOUT_SECONDS,
        check=False,
    )


def test_a_runner_fails_on_a_deactivated_path_and_reads_the_same_value_once_reactivated(
    urls: dict[str, str], master_key: bytes, tmp_path: Path
) -> None:
    asyncio.run(_seed(urls["rv_admin"], master_key))
    home = _dev_home(tmp_path, master_key)
    manifest = tmp_path / "deactivate.manifest.yaml"
    manifest.write_text(f"API_TOKEN:\n  path: {PATH}\n", encoding="utf-8")
    env = _console_env(
        home,
        urls["rv_batch"],
        {RUNNER_PROVENANCE_ENV: "batch_bootstrap", BATCH_BOOTSTRAP_PRINCIPAL_ENV: "rv_batch"},
    )
    runner_args = (
        "--dev-key", "--redis-key-prefix", KEY_PREFIX, "--manifest", str(manifest), "--",
        sys.executable, "-c", "import os, sys; sys.stdout.write(os.environ['API_TOKEN'])",
    )

    def store_call(operation: Callable[[RuntimeVaultStore], Awaitable[Any]]) -> Any:
        async def call() -> Any:
            client = redis.from_url(urls["rv_admin"], decode_responses=True)
            try:
                return await operation(
                    RuntimeVaultStore(client, key_prefix=KEY_PREFIX, master_key=master_key)
                )
            finally:
                await client.aclose()

        return asyncio.run(call())

    before = _console("wmah-secret-run", *runner_args, env=env)
    assert (before.returncode, before.stdout) == (0, VALUE_V1), before.stderr

    store_call(lambda store: store.deactivate_secret(PATH, actor=ACTOR))
    off = _console("wmah-secret-run", *runner_args, env=env)
    assert off.returncode != 0
    assert off.stdout == ""
    assert f"runtime vault secret has no active version: {PATH}" in off.stderr

    store_call(lambda store: store.activate_secret(PATH, "rv_v1", actor=ACTOR))
    again = _console("wmah-secret-run", *runner_args, env=env)
    assert (again.returncode, again.stdout) == (0, VALUE_V1), again.stderr


@pytest.mark.parametrize(
    ("script", "actor_args", "expected_actor"),
    [
        ("wmah-secret", ("--actor", "carol"), "carol"),
        # The legacy name runs the same entry point; without --actor the actor is the
        # Redis account (ACL WHOAMI), as for activate.
        ("wm-secret", (), "rv_admin"),
    ],
)
def test_the_cli_deactivates_through_both_names_and_refuses_a_second_time(
    urls: dict[str, str],
    master_key: bytes,
    tmp_path: Path,
    script: str,
    actor_args: tuple[str, ...],
    expected_actor: str,
) -> None:
    asyncio.run(_seed(urls["rv_admin"], master_key))
    env = _console_env(_dev_home(tmp_path, master_key), urls["rv_admin"])
    args = ("--dev-key", "--redis-key-prefix", KEY_PREFIX, *actor_args, "deactivate", PATH)

    async def read() -> tuple[dict[str, Any], list[dict[str, str]]]:
        root = redis.from_url(urls["rv_root"], decode_responses=True)
        try:
            return await _keyspace(root), [fields for _id, fields in await _entries(root)]
        finally:
            await root.aclose()

    _, entries_before = asyncio.run(read())
    done = _console(script, *args, env=env)
    assert done.returncode == 0, done.stderr
    assert json.loads(done.stdout) == {"path": PATH, "prior_active_version": "rv_v1"}
    after, entries = asyncio.run(read())
    new = entries[len(entries_before):]
    assert [e["event_type"] for e in new] == ["secret_deactivate"]
    assert new[0]["actor"] == expected_actor
    assert new[0]["prior_active_version"] == "rv_v1"
    # The CLI stamps no provenance, as for its other mutations.
    assert "provenance" not in new[0]

    refused = _console(script, *args, env=env)
    assert refused.returncode != 0
    assert f"runtime vault secret has no active version: {PATH}" in refused.stderr
    assert asyncio.run(read())[0] == after
