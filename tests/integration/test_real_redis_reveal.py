"""reveal_version and the #67 audit additions against a real Redis (docker-gated).

The FakeRedis suite (tests/unit/test_store_reveal.py) proves the ordering and the
fail-closed policy against a fake that cannot be wrong about Redis. These tests prove the
parts a fake cannot: that the strict emitter refuses when REAL Redis refuses an XADD —
by ACL command denial, by ACL key denial, and on a read-only replica, the failover shape
in which every read still succeeds — and that the changed ACTIVATE_VERSION_LUA really
returns the version it replaced.

The ACL here differs from test_real_redis_contracts.py on purpose: there rv_admin's key
pattern (`~lag:runtime_vault:*`) does not cover the audit stream (`lag:vault:audit:stream`),
so every best-effort emit in that file is silently refused. That is exactly the user
`rv_nostream` models below — and the one a reveal must refuse to disclose through.
"""

from __future__ import annotations

import asyncio
import subprocess
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
import redis.asyncio as redis
from redis.exceptions import NoPermissionError, ReadOnlyError

import wm_runtime_vault.store as store_module
from tests.integration._docker_lane import REQUIRE_REDIS_ENV, lane_unavailable, require_docker
from tests.integration.test_real_redis_contracts import REDIS_IMAGE, _wait_for_redis_ready
from wm_runtime_vault.models import (
    RuntimeVaultAuditError,
    RuntimeVaultCryptoError,
    RuntimeVaultNotFoundError,
    RuntimeVaultPermissionError,
)
from wm_runtime_vault.store import RuntimeVaultStore, vault_audit_stream_key

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
OTHER_MASTER_KEY = b"abcdef0123456789abcdef0123456789"
KEY_PREFIX = "lag"
STREAM_KEY = vault_audit_stream_key(KEY_PREFIX)
PATH = "prod/wm-lag/DATABASE_URL"
OTHER_SERVICE_PATH = "prod/wm-batch/BATCH_TOKEN"
SECRET_V1 = "CANARY-real-redis-reveal-v1"
SECRET_V2 = "CANARY-real-redis-reveal-v2"
ACTOR = "alice"
REASON = "INC-1234 verify rotated DSN"
REPLICA_SYNC_TIMEOUT_SECONDS = 30.0

PASSWORDS = {
    # Harness only: flush between tests and read the stream back.
    "rv_root": "rv_root_local_pw",
    # The admin app's shape: vault keys AND the audit stream.
    "rv_admin": "rv_admin_local_pw",
    # Same keys, XADD the command denied.
    "rv_noxadd": "rv_noxadd_local_pw",
    # Vault keys only — the stream key is outside its key pattern.
    "rv_nostream": "rv_nostream_local_pw",
    # One service's secrets plus the stream: a reveal elsewhere is an ACL denial.
    "rv_scoped": "rv_scoped_local_pw",
}
ACL_LINES = [
    "user default off",
    f"user rv_root on >{PASSWORDS['rv_root']} ~* &* +@all",
    f"user rv_admin on >{PASSWORDS['rv_admin']} ~{KEY_PREFIX}:runtime_vault:* ~{STREAM_KEY} +@all",
    (
        f"user rv_noxadd on >{PASSWORDS['rv_noxadd']} "
        f"~{KEY_PREFIX}:runtime_vault:* ~{STREAM_KEY} +@all -xadd"
    ),
    f"user rv_nostream on >{PASSWORDS['rv_nostream']} ~{KEY_PREFIX}:runtime_vault:* +@all",
    (
        f"user rv_scoped on >{PASSWORDS['rv_scoped']} "
        f"~{KEY_PREFIX}:runtime_vault:secret:prod%2Fwm-lag%2F* ~{STREAM_KEY} +@all"
    ),
]


def _docker(*args: str, check: bool = False) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["docker", *args], capture_output=True, text=True, check=check)


def _start_redis(config_dir: Path, extra_conf: list[str]) -> str:
    """Start a disposable Redis with this module's ACL; return its container id."""
    config_dir.mkdir(parents=True)
    (config_dir / "redis.conf").write_text(
        "\n".join(
            [
                "port 6379",
                "bind 0.0.0.0",
                "protected-mode no",
                "aclfile /usr/local/etc/redis/users.acl",
                *extra_conf,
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
    return result.stdout.strip()


def _urls(container_id: str) -> dict[str, str]:
    port = _docker("port", container_id, "6379/tcp", check=True).stdout.strip().rsplit(":", 1)[1]
    return {user: f"redis://{user}:{pw}@127.0.0.1:{port}/0" for user, pw in PASSWORDS.items()}


@pytest.fixture(scope="module")
def reveal_redis(tmp_path_factory: pytest.TempPathFactory) -> Iterator[dict[str, Any]]:
    require_docker(require_env=REQUIRE_REDIS_ENV, purpose="real Redis reveal tests")
    container_id = _start_redis(tmp_path_factory.mktemp("reveal-redis") / "master", [])
    try:
        urls = _urls(container_id)
        _wait_for_redis_ready(urls["rv_root"])
        yield {"container_id": container_id, "urls": urls}
    finally:
        _docker("rm", "-f", "-v", container_id)


@pytest.fixture
def urls(reveal_redis: dict[str, Any]) -> dict[str, str]:
    async def flush() -> None:
        root = redis.from_url(reveal_redis["urls"]["rv_root"], decode_responses=True)
        try:
            await root.flushall()
        finally:
            await root.aclose()

    asyncio.run(flush())
    return reveal_redis["urls"]


async def _entries(root: Any) -> list[dict[str, str]]:
    return [fields for _id, fields in await root.xrange(STREAM_KEY)]


async def _seed(url: str) -> None:
    client = redis.from_url(url, decode_responses=True)
    try:
        store = RuntimeVaultStore(client, key_prefix=KEY_PREFIX, master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path=PATH, value=SECRET_V1, env="prod", service="wm-lag",
            secret_name="DATABASE_URL", version="rv_v1", activate=True,
        )
        await store.write_secret(
            path=PATH, value=SECRET_V2, env="prod", service="wm-lag",
            secret_name="DATABASE_URL", version="rv_v2",
        )
        await store.write_secret(
            path=OTHER_SERVICE_PATH, value="CANARY-batch", env="prod", service="wm-batch",
            secret_name="BATCH_TOKEN", version="rv_b1", activate=True,
        )
    finally:
        await client.aclose()


class _ClientWithoutXadd:
    """A real redis-py client with only xadd hidden: every other call reaches Redis."""

    def __init__(self, inner: Any) -> None:
        self._inner = inner

    def __getattr__(self, name: str) -> Any:
        if name == "xadd":
            raise AttributeError(name)
        return getattr(self._inner, name)


def _run_against(urls: dict[str, str], body) -> None:
    """Seed, then run body(root, admin) with both clients closed afterwards."""

    async def scenario() -> None:
        await _seed(urls["rv_admin"])
        root = redis.from_url(urls["rv_root"], decode_responses=True)
        admin = redis.from_url(urls["rv_admin"], decode_responses=True)
        try:
            await body(root, admin)
        finally:
            await admin.aclose()
            await root.aclose()

    asyncio.run(scenario())


# --- success, and read_version beside it --------------------------------------------


def test_real_redis_reveal_records_one_authorized_event_then_discloses(
    urls: dict[str, str],
) -> None:
    async def body(root: Any, admin: Any) -> None:
        store = RuntimeVaultStore(
            admin, key_prefix=KEY_PREFIX, master_key=RAW_MASTER_KEY, provenance="admin_ui"
        )
        before = len(await _entries(root))
        assert before > 0, "seeding wrote no audit events: the stream is not writable here"

        resolved = await store.reveal_version(PATH, "rv_v1", actor=ACTOR, reason=REASON)

        assert resolved.value == SECRET_V1
        new = (await _entries(root))[before:]
        assert len(new) == 1, new
        entry = new[0]
        assert entry["event_type"] == "read_access"
        assert entry["operation"] == "reveal"
        assert entry["outcome"] == "authorized"
        assert entry["actor"] == ACTOR
        assert entry["reason"] == REASON
        assert entry["version"] == "rv_v1"
        assert entry["secret_path"] == PATH
        assert entry["provenance"] == "admin_ui"
        assert entry["can_decrypt"] == "true"
        for field_value in entry.values():
            assert SECRET_V1 not in field_value

        # The runner/CLI read on the same server keeps its post-read ok event, unchanged.
        before = len(await _entries(root))
        assert (await store.read_version(PATH, "rv_v1")).value == SECRET_V1
        new = (await _entries(root))[before:]
        assert [(e["operation"], e["outcome"]) for e in new] == [("read", "ok")]
        assert "actor" not in new[0] and "reason" not in new[0]

    _run_against(urls, body)


def test_real_redis_reveal_of_an_absent_version_records_nothing(urls: dict[str, str]) -> None:
    async def body(root: Any, admin: Any) -> None:
        store = RuntimeVaultStore(admin, key_prefix=KEY_PREFIX, master_key=RAW_MASTER_KEY)
        before = len(await _entries(root))

        with pytest.raises(RuntimeVaultNotFoundError):
            await store.reveal_version(PATH, "rv_missing", actor=ACTOR, reason=REASON)
        with pytest.raises(RuntimeVaultNotFoundError):
            await store.reveal_version(
                "prod/wm-lag/NEVER_WRITTEN", actor=ACTOR, reason=REASON
            )

        assert len(await _entries(root)) == before

    _run_against(urls, body)


# --- strict emit: three refusals by a real server, plus the two client-side modes ----


@pytest.mark.parametrize("user", ["rv_noxadd", "rv_nostream"], ids=["command-denied", "key-denied"])
def test_real_redis_reveal_withholds_the_value_when_acl_refuses_the_xadd(
    urls: dict[str, str], user: str
) -> None:
    async def body(root: Any, _admin: Any) -> None:
        denied = redis.from_url(urls[user], decode_responses=True)
        try:
            store = RuntimeVaultStore(denied, key_prefix=KEY_PREFIX, master_key=RAW_MASTER_KEY)
            # Precondition: this principal CAN read the secret. Without it, a refusal
            # below could come from the read, not from the stream.
            assert (await store.read_version(PATH, "rv_v1")).value == SECRET_V1
            before = len(await _entries(root))

            with pytest.raises(RuntimeVaultAuditError) as excinfo:
                await store.reveal_version(PATH, "rv_v1", actor=ACTOR, reason=REASON)

            assert isinstance(excinfo.value.__cause__, NoPermissionError)
            assert len(await _entries(root)) == before
        finally:
            await denied.aclose()

    _run_against(urls, body)


def test_real_redis_reveal_without_xadd_on_the_client(urls: dict[str, str]) -> None:
    async def body(root: Any, admin: Any) -> None:
        store = RuntimeVaultStore(
            _ClientWithoutXadd(admin), key_prefix=KEY_PREFIX, master_key=RAW_MASTER_KEY
        )
        before = len(await _entries(root))

        with pytest.raises(RuntimeVaultAuditError, match="does not support xadd"):
            await store.reveal_version(PATH, "rv_v1", actor=ACTOR, reason=REASON)

        assert len(await _entries(root)) == before

    _run_against(urls, body)


def test_real_redis_reveal_refuses_rather_than_drops_a_rejected_field(
    urls: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        store_module,
        "_AUDIT_STREAM_ALLOWED_FIELDS",
        store_module._AUDIT_STREAM_ALLOWED_FIELDS - {"reason"},
    )

    async def body(root: Any, admin: Any) -> None:
        store = RuntimeVaultStore(admin, key_prefix=KEY_PREFIX, master_key=RAW_MASTER_KEY)
        before = len(await _entries(root))

        with pytest.raises(RuntimeVaultAuditError, match="'reason' is not allowlisted"):
            await store.reveal_version(PATH, "rv_v1", actor=ACTOR, reason=REASON)

        assert len(await _entries(root)) == before

    _run_against(urls, body)


def test_real_redis_reveal_on_a_read_only_replica_withholds_the_value(
    reveal_redis: dict[str, Any], urls: dict[str, str], tmp_path: Path
) -> None:
    """The failover shape (plan F13): a long-lived client left on a node that became a
    replica reads everything and writes nothing. read_version there discloses with its
    audit silently dropped — shown below as the contrast — and reveal_version must not."""
    master_ip = _docker(
        "inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
        reveal_redis["container_id"], check=True,
    ).stdout.strip()
    assert master_ip, "the master container has no bridge IP to replicate from"

    async def seed_master() -> int:
        await _seed(urls["rv_admin"])
        root = redis.from_url(urls["rv_root"], decode_responses=True)
        try:
            return await root.xlen(STREAM_KEY)
        finally:
            await root.aclose()

    master_events = asyncio.run(seed_master())
    replica_id = _start_redis(
        tmp_path / "replica",
        [
            f"replicaof {master_ip} 6379",
            "masteruser rv_root",
            f"masterauth {PASSWORDS['rv_root']}",
        ],
    )
    try:
        replica_urls = _urls(replica_id)
        _wait_for_redis_ready(replica_urls["rv_root"])

        async def scenario() -> None:
            root = redis.from_url(replica_urls["rv_root"], decode_responses=True)
            admin = redis.from_url(replica_urls["rv_admin"], decode_responses=True)
            try:
                store = RuntimeVaultStore(admin, key_prefix=KEY_PREFIX, master_key=RAW_MASTER_KEY)
                deadline = time.monotonic() + REPLICA_SYNC_TIMEOUT_SECONDS
                while True:
                    info = await root.info("replication")
                    if info.get("master_link_status") == "up" and await root.exists(
                        store.version_key(PATH, "rv_v1")
                    ):
                        break
                    assert time.monotonic() < deadline, f"replica never synced: {info}"
                    await asyncio.sleep(0.2)
                assert info["role"] == "slave"

                # Contrast: the best-effort path discloses on this node with no record.
                assert (await store.read_version(PATH, "rv_v1")).value == SECRET_V1

                with pytest.raises(RuntimeVaultAuditError) as excinfo:
                    await store.reveal_version(PATH, "rv_v1", actor=ACTOR, reason=REASON)

                assert isinstance(excinfo.value.__cause__, ReadOnlyError)
                assert await root.xlen(STREAM_KEY) == master_events
            finally:
                await admin.aclose()
                await root.aclose()

        asyncio.run(scenario())
    finally:
        _docker("rm", "-f", "-v", replica_id)


# --- decrypt failure and ACL denial on a real server ---------------------------------


def test_real_redis_decrypt_failure_follows_the_authorized_event(urls: dict[str, str]) -> None:
    async def body(root: Any, admin: Any) -> None:
        store = RuntimeVaultStore(admin, key_prefix=KEY_PREFIX, master_key=OTHER_MASTER_KEY)
        before = len(await _entries(root))

        with pytest.raises(RuntimeVaultCryptoError):
            await store.reveal_version(PATH, "rv_v1", actor=ACTOR, reason=REASON)

        new = (await _entries(root))[before:]
        assert [(e["event_type"], e["outcome"]) for e in new] == [
            ("read_access", "authorized"),
            ("decrypt_failure", "decrypt_failed"),
        ]
        assert new[1]["actor"] == ACTOR and new[1]["operation"] == "reveal"

    _run_against(urls, body)


def test_real_redis_denied_reveal_is_recorded_with_the_actor(urls: dict[str, str]) -> None:
    async def body(root: Any, _admin: Any) -> None:
        scoped = redis.from_url(urls["rv_scoped"], decode_responses=True)
        try:
            store = RuntimeVaultStore(scoped, key_prefix=KEY_PREFIX, master_key=RAW_MASTER_KEY)
            before = len(await _entries(root))

            with pytest.raises(RuntimeVaultPermissionError) as excinfo:
                await store.reveal_version(OTHER_SERVICE_PATH, actor=ACTOR, reason=REASON)

            assert excinfo.value.operation == "reveal"
            new = (await _entries(root))[before:]
            assert [e["event_type"] for e in new] == ["permission_denied"]
            assert new[0]["operation"] == "reveal"
            assert new[0]["actor"] == ACTOR
            assert new[0]["secret_path"] == OTHER_SERVICE_PATH
        finally:
            await scoped.aclose()

    _run_against(urls, body)


# --- the other #67 additions, where only a real server can be wrong ------------------


def test_real_redis_activate_script_returns_the_version_it_replaced(urls: dict[str, str]) -> None:
    """ACTIVATE_VERSION_LUA changed in #67; the fake re-implements it in Python, so only
    a real server executes the script that ships."""

    async def body(root: Any, admin: Any) -> None:
        store = RuntimeVaultStore(admin, key_prefix=KEY_PREFIX, master_key=RAW_MASTER_KEY)
        path = "prod/wm-lag/ROTATED"
        for version in ("rv_r1", "rv_r2"):
            await store.write_secret(
                path=path, value=f"CANARY-{version}", env="prod", service="wm-lag",
                secret_name="ROTATED", version=version,
            )
        before = len(await _entries(root))

        for version in ("rv_r1", "rv_r2", "rv_r1"):
            activation = await store.activate_secret(path, version, actor=ACTOR)
            assert activation.version == version

        activations = [
            e for e in (await _entries(root))[before:] if e["event_type"] == "secret_activate"
        ]
        assert [e["version"] for e in activations] == ["rv_r1", "rv_r2", "rv_r1"]
        assert "prior_active_version" not in activations[0]
        assert [e["prior_active_version"] for e in activations[1:]] == ["rv_r1", "rv_r2"]
        assert (await store.get_activation(path)).version == "rv_r1"

    _run_against(urls, body)


def test_real_redis_list_all_paths_is_keyless_and_unscoped(urls: dict[str, str]) -> None:
    async def body(root: Any, admin: Any) -> None:
        keyless = RuntimeVaultStore(admin, key_prefix=KEY_PREFIX)
        before = len(await _entries(root))

        paths = await keyless.list_all_paths(actor=ACTOR)

        assert paths == [OTHER_SERVICE_PATH, PATH]
        new = (await _entries(root))[before:]
        assert len(new) == 1
        assert new[0]["operation"] == "list"
        assert new[0]["path_count"] == "2"
        assert new[0]["actor"] == ACTOR
        assert new[0]["can_decrypt"] == "false"
        assert "prefix" not in new[0]

    _run_against(urls, body)
