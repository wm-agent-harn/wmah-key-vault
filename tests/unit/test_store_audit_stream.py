"""Durable audit-stream emit (#41): metadata-only Redis Stream emit alongside logging.

The security-critical assertion here is CANARY: a secret value must never appear in
any audit-stream field. The other tests lock the event taxonomy, provenance plumbing,
and post-state (active_version) reconstruction contract the wmah-data sink depends on.
"""

from __future__ import annotations

import asyncio

from tests.integration._fake_redis import FakeRedis
from wm_runtime_vault.store import RuntimeVaultStore, vault_audit_stream_key

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
CANARY = "CANARY-postgres://user:SUPERSECRETpw@db/prod-do-not-leak"
PATH = "prod/wm-lag/DATABASE_URL"


class FakeRedisWithStream(FakeRedis):
    """FakeRedis that captures xadd entries so the emit contract can be asserted."""

    def __init__(self, *args: object, **kwargs: object) -> None:
        super().__init__(*args, **kwargs)  # type: ignore[arg-type]
        self.stream: list[dict[str, str]] = []

    async def xadd(self, key: str, fields: dict[str, str]) -> str:
        self.stream.append({"_stream": key, **fields})
        return f"{len(self.stream)}-0"


def _events(stream: list[dict[str, str]], event_type: str) -> list[dict[str, str]]:
    return [e for e in stream if e.get("event_type") == event_type]


def test_audit_stream_never_leaks_secret_value() -> None:
    """CANARY: the plaintext secret must not appear in ANY stream field, ever."""

    async def scenario() -> None:
        redis = FakeRedisWithStream()
        store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path=PATH, value=CANARY, env="prod", service="wm-lag",
            secret_name="DATABASE_URL", version="rv_v1", activate=True,
        )
        await store.read_latest(PATH)          # read_access
        await store.list_paths("prod")          # read_access (list)
        await store.delete_secret(PATH)         # secret_delete

        assert redis.stream, "expected audit events to be emitted"
        for entry in redis.stream:
            for field, value in entry.items():
                assert CANARY not in value, f"secret value leaked into stream field {field!r}"
                assert "SUPERSECRETpw" not in value, f"secret substring leaked into {field!r}"

    asyncio.run(scenario())


def test_audit_stream_emits_taxonomy_and_stream_key() -> None:
    async def scenario() -> None:
        redis = FakeRedisWithStream()
        store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path=PATH, value=CANARY, env="prod", service="wm-lag",
            secret_name="DATABASE_URL", version="rv_v1", activate=True,
        )
        await store.read_latest(PATH)
        await store.list_paths("prod")
        await store.delete_secret(PATH)

        # all entries land on the prefix-derived stream key
        assert {e["_stream"] for e in redis.stream} == {vault_audit_stream_key("wmah")}

        write = _events(redis.stream, "secret_write")
        assert len(write) == 1
        assert write[0]["secret_path"] == PATH
        assert write[0]["version"] == "rv_v1"
        assert write[0]["key_id"]
        assert write[0]["active_version"] == "rv_v1"  # activated in the same call
        assert write[0]["outcome"] == "ok"

        assert _events(redis.stream, "secret_activate")  # emitted on activate=True write
        assert _events(redis.stream, "secret_delete")

        reads = _events(redis.stream, "read_access")
        assert any(r.get("operation") == "read" and r.get("secret_path") == PATH for r in reads)
        assert any(r.get("operation") == "list" and r.get("prefix") == "prod" for r in reads)

    asyncio.run(scenario())


def test_read_access_carries_runner_provenance() -> None:
    """read_access ('누가 읽었나') carries the runner provenance/principal when injected."""

    async def scenario() -> None:
        redis = FakeRedisWithStream()
        store = RuntimeVaultStore(
            redis, key_prefix="wmah", master_key=RAW_MASTER_KEY,
            provenance="batch_bootstrap", principal="default",
        )
        await store.write_secret(
            path=PATH, value=CANARY, env="prod", service="wm-lag",
            secret_name="DATABASE_URL", version="rv_v1", activate=True,
        )
        await store.read_latest(PATH)

        reads = _events(redis.stream, "read_access")
        assert reads and all(r["provenance"] == "batch_bootstrap" for r in reads)
        assert all(r["principal"] == "default" for r in reads)

    asyncio.run(scenario())


def test_write_inactive_emits_current_active_as_post_state() -> None:
    """M1 (Critic): write(activate=false) must emit the UNCHANGED current active version,
    not NULL — otherwise the sink misreads a still-active secret as inactive."""

    async def scenario() -> None:
        redis = FakeRedisWithStream()
        store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path=PATH, value="v1val", env="prod", service="wm-lag",
            secret_name="DATABASE_URL", version="rv_v1", activate=True,
        )
        await store.write_secret(
            path=PATH, value="v2val", env="prod", service="wm-lag",
            secret_name="DATABASE_URL", version="rv_v2", activate=False,
        )
        writes = _events(redis.stream, "secret_write")
        v2 = next(w for w in writes if w["version"] == "rv_v2")
        assert v2["active_version"] == "rv_v1"  # v1 still active; v2 written inactive

    asyncio.run(scenario())


def test_audit_stream_drops_non_allowlisted_field() -> None:
    """CodeRabbit #42: a field name outside the allowlist is dropped, its value never
    serialized — so a future careless call site cannot leak a secret through the emit."""

    async def scenario() -> None:
        redis = FakeRedisWithStream()
        store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)
        await store._emit_audit_stream(
            "read_access",
            secret_path="prod/x/Y",  # allowlisted → kept
            value="LEAK-must-be-dropped",  # NOT allowlisted → dropped, value never stored
            envelope="ENVELOPE-must-be-dropped",  # NOT allowlisted → dropped
        )
        assert len(redis.stream) == 1
        entry = redis.stream[0]
        assert entry["secret_path"] == "prod/x/Y"
        assert "value" not in entry and "envelope" not in entry
        for field_value in entry.values():
            assert "LEAK-must-be-dropped" not in field_value
            assert "ENVELOPE-must-be-dropped" not in field_value

    asyncio.run(scenario())


def test_emit_is_noop_without_xadd() -> None:
    """A redis client lacking xadd (existing fakes) must not break vault ops."""

    async def scenario() -> None:
        redis = FakeRedis()  # no xadd
        store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)
        meta = await store.write_secret(
            path=PATH, value=CANARY, env="prod", service="wm-lag",
            secret_name="DATABASE_URL", version="rv_v1", activate=True,
        )
        assert meta.is_active is True  # op succeeds even though emit is a no-op

    asyncio.run(scenario())


# --- inspect emission (#47) ---------------------------------------------------------
#
# Before #47 only list_paths emitted, so `wmah-secret inspect` — keyless-capable since #44
# and a strictly larger disclosure than list (every version, key_id, activation history) —
# left no trace at all. These tests lock both that it emits and that it emits ONCE: the
# obvious emission point, get_activation, is a helper shared by write/activate/delete/read,
# and list_secret_versions calls it internally, so a naive placement double-counts.


async def _seed(redis: FakeRedis) -> None:
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)
    await store.write_secret(
        path=PATH, value=CANARY, env="prod", service="wm-lag",
        secret_name="DATABASE_URL", version="rv_v1", activate=True,
    )


def _inspect_events(stream: list[dict[str, str]]) -> list[dict[str, str]]:
    return [e for e in _events(stream, "read_access") if e.get("operation") == "inspect"]


def test_inspect_emits_exactly_one_read_access() -> None:
    async def scenario() -> None:
        redis = FakeRedisWithStream()
        await _seed(redis)
        redis.stream.clear()

        store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)
        await store.list_secret_versions(env="prod", service="wm-lag", secret_name="DATABASE_URL")

        emitted = _inspect_events(redis.stream)
        assert len(emitted) == 1, f"expected exactly one inspect event, got {redis.stream}"
        assert emitted[0]["secret_path"] == PATH
        assert emitted[0]["outcome"] == "ok"
        # Pairs with test_keyless_inspect_is_recorded_and_marked_can_decrypt_false: the
        # column earns its place only if BOTH values are produced. Asserting one side
        # alone would still pass if can_decrypt were hardwired to that value.
        assert emitted[0]["can_decrypt"] == "true"
        # The nested get_activation must not add a second read_access of its own.
        assert len(_events(redis.stream, "read_access")) == 1

    asyncio.run(scenario())


def test_inspect_is_distinguishable_from_list_and_read() -> None:
    """One operation value per disclosure shape, so an auditor can tell them apart."""

    async def scenario() -> None:
        redis = FakeRedisWithStream()
        await _seed(redis)
        redis.stream.clear()

        store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)
        await store.list_paths("prod")
        await store.read_latest(PATH)
        await store.list_secret_versions(env="prod", service="wm-lag", secret_name="DATABASE_URL")

        ops = [e.get("operation") for e in _events(redis.stream, "read_access")]
        assert sorted(ops) == ["inspect", "list", "read"], ops

    asyncio.run(scenario())


def test_keyless_inspect_is_recorded_and_marked_can_decrypt_false() -> None:
    """The gap #47 closes: a metadata-only reader inspecting a path used to be invisible."""

    async def scenario() -> None:
        redis = FakeRedisWithStream()
        await _seed(redis)
        redis.stream.clear()

        keyless = RuntimeVaultStore(redis, key_prefix="wmah")  # no master key (#44)
        await keyless.list_secret_versions(
            env="prod", service="wm-lag", secret_name="DATABASE_URL"
        )

        emitted = _inspect_events(redis.stream)
        assert len(emitted) == 1
        assert emitted[0]["can_decrypt"] == "false"

    asyncio.run(scenario())


def test_read_latest_still_emits_one_read_access() -> None:
    """Regression guard for the emission-point choice: get_activation stayed silent, so a
    decrypting read is still one event rather than two."""

    async def scenario() -> None:
        redis = FakeRedisWithStream()
        await _seed(redis)
        redis.stream.clear()

        store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)
        await store.read_latest(PATH)

        reads = _events(redis.stream, "read_access")
        assert len(reads) == 1, f"get_activation must not emit on its own: {redis.stream}"
        assert reads[0]["operation"] == "read"

    asyncio.run(scenario())


def test_mutations_do_not_gain_a_spurious_read_access() -> None:
    """write/activate/delete all call get_activation internally; none may look like a read."""

    async def scenario() -> None:
        redis = FakeRedisWithStream()
        store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path=PATH, value=CANARY, env="prod", service="wm-lag",
            secret_name="DATABASE_URL", version="rv_v1", activate=True,
        )
        await store.write_secret(
            path=PATH, value=CANARY, env="prod", service="wm-lag",
            secret_name="DATABASE_URL", version="rv_v2",
        )
        await store.activate_secret(PATH, "rv_v2")
        await store.delete_secret(PATH)

        assert _events(redis.stream, "read_access") == []

    asyncio.run(scenario())


def test_inspect_emits_for_a_path_that_holds_nothing() -> None:
    """Mirrors list_paths' emit-on-zero: "this path holds nothing" is still an answer given."""

    async def scenario() -> None:
        redis = FakeRedisWithStream()
        store = RuntimeVaultStore(redis, key_prefix="wmah")
        await store.list_secret_versions(env="prod", service="wm-lag", secret_name="NEVER_WRITTEN")

        emitted = _inspect_events(redis.stream)
        assert len(emitted) == 1
        assert emitted[0]["secret_path"] == "prod/wm-lag/NEVER_WRITTEN"

    asyncio.run(scenario())
