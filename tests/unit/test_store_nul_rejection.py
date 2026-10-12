"""A NUL (0x00) in caller-supplied text bound for the audit stream is refused at the store
entry, before Redis is touched (#67 review 1R).

Why at the entry: PostgreSQL text cannot hold U+0000, and wmah-data's vault_audit_sink
commits a batch together with its stream checkpoint in one transaction — so a single such
entry fails that batch and every batch after it, halting replication of the whole stream.
A best-effort emitter dropping the entry would not be enough either: the operation itself
would still have happened without its audit row.

Each case asserts both halves of "refused before Redis" — ValueError, and NO Redis
operation (no key touched, no stream entry). Each is paired with a control: the same call
with the NUL removed DOES reach Redis, so the silence is caused by the NUL and nothing else.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable

import pytest

from tests.integration._fake_redis import FakeRedis, SharedRedisState
from wm_runtime_vault.crypto import DEFAULT_RUNTIME_VAULT_KEY_ID
from wm_runtime_vault.store import RuntimeVaultStore

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
PATH = "prod/wm-lag/DATABASE_URL"
ACTOR = "alice"
REASON = "INC-1234 verify rotated DSN"


class RecordingRedis(FakeRedis):
    """FakeRedis that records every key operation and every stream entry."""

    def __init__(self, state: SharedRedisState) -> None:
        self.ops: list[tuple[str, str]] = []
        super().__init__(state, before_op_hook=lambda mode, key: self.ops.append((mode, key)))
        self.stream: list[dict[str, str]] = []

    async def xadd(self, key: str, fields: dict[str, str]) -> str:
        self.stream.append(dict(fields))
        return f"{len(self.stream)}-0"


def _seeded_state() -> SharedRedisState:
    state = SharedRedisState()
    store = RuntimeVaultStore(FakeRedis(state), key_prefix="wmah", master_key=RAW_MASTER_KEY)
    asyncio.run(
        store.write_secret(
            path=PATH, value="seed-value", env="prod", service="wm-lag",
            secret_name="DATABASE_URL", version="rv_v1", activate=True,
        )
    )
    return state


def _with_nul(text: str) -> str:
    # In the middle, not at an end: strip() must not be what removes it.
    middle = len(text) // 2
    return f"{text[:middle]}\x00{text[middle:]}"


Call = Callable[[RuntimeVaultStore, str], Awaitable[object]]

# (field under test, its clean value, the call that carries it). The clean value is
# chosen so the control call succeeds against the seeded state.
CASES: list[tuple[str, str, Call]] = [
    ("reveal-reason", REASON,
     lambda s, v: s.reveal_version(PATH, actor=ACTOR, reason=v)),
    ("reveal-actor", ACTOR,
     lambda s, v: s.reveal_version(PATH, actor=v, reason=REASON)),
    ("reveal-path", "DATABASE_URL",
     lambda s, v: s.reveal_version(f"prod/wm-lag/{v}", actor=ACTOR, reason=REASON)),
    ("reveal-version", "rv_v1",
     lambda s, v: s.reveal_version(PATH, v, actor=ACTOR, reason=REASON)),
    ("list_all_paths-actor", ACTOR,
     lambda s, v: s.list_all_paths(actor=v)),
    ("list_paths-actor", ACTOR,
     lambda s, v: s.list_paths("prod", actor=v)),
    ("list_paths-prefix", "prod",
     lambda s, v: s.list_paths(v)),
    ("list_secret_versions-actor", ACTOR,
     lambda s, v: s.list_secret_versions(
         env="prod", service="wm-lag", secret_name="DATABASE_URL", actor=v)),
    ("list_secret_versions-name", "DATABASE_URL",
     lambda s, v: s.list_secret_versions(env="prod", service="wm-lag", secret_name=v)),
    ("write-actor", ACTOR,
     lambda s, v: s.write_secret(
         path=PATH, value="new-value", env="prod", service="wm-lag",
         secret_name="DATABASE_URL", version="rv_v2", actor=v)),
    ("write-path", "DATABASE_URL",
     lambda s, v: s.write_secret(
         path=f"prod/wm-lag/{v}", value="new-value", env="prod", service="wm-lag",
         secret_name=v, version="rv_v2")),
    # key_id reaches the stream on write (secret_write carries it); only the field check
    # guards it, since it is not part of the path.
    ("write-key_id", DEFAULT_RUNTIME_VAULT_KEY_ID,
     lambda s, v: s.write_secret(
         path=PATH, value="new-value", env="prod", service="wm-lag",
         secret_name="DATABASE_URL", version="rv_v2", key_id=v)),
    # The version argument used to reach _permission_guard un-normalized (2R).
    ("resolution_status-version", "rv_v1",
     lambda s, v: s.resolution_status(PATH, v)),
    ("activate-actor", ACTOR,
     lambda s, v: s.activate_secret(PATH, "rv_v1", actor=v)),
    ("set_active_version-actor", ACTOR,
     lambda s, v: s.set_active_version(
         env="prod", service="wm-lag", secret_name="DATABASE_URL", version="rv_v1", actor=v)),
    ("delete-actor", ACTOR,
     lambda s, v: s.delete_secret(PATH, actor=v)),
    ("deactivate-actor", ACTOR,
     lambda s, v: s.deactivate_secret(PATH, actor=v)),
    ("deactivate-path", "DATABASE_URL",
     lambda s, v: s.deactivate_secret(f"prod/wm-lag/{v}", actor=ACTOR)),
]


def _run(call: Call, value: str) -> tuple[RecordingRedis, BaseException | None]:
    redis = RecordingRedis(_seeded_state())
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)
    try:
        asyncio.run(call(store, value))
    except Exception as exc:  # noqa: BLE001 — the caller asserts on the exception
        return redis, exc
    return redis, None


@pytest.mark.parametrize("field,clean,call", CASES, ids=[c[0] for c in CASES])
def test_a_nul_is_refused_before_redis_is_touched(field: str, clean: str, call: Call) -> None:
    value = _with_nul(clean)
    redis, exc = _run(call, value)

    assert isinstance(exc, ValueError), f"{field}: expected ValueError, got {exc!r}"
    assert "NUL (0x00)" in str(exc)
    # The message names the field, never the value it refused.
    assert "\x00" not in str(exc)
    assert redis.ops == []
    assert redis.stream == []


@pytest.mark.parametrize("field,clean,call", CASES, ids=[c[0] for c in CASES])
def test_control_the_same_call_without_the_nul_reaches_redis(
    field: str, clean: str, call: Call
) -> None:
    redis, exc = _run(call, clean)

    assert exc is None, f"{field}: control call failed: {exc!r}"
    assert redis.ops, f"{field}: control call never touched Redis"
    assert redis.stream, f"{field}: control call recorded no audit entry"


# --- the store's own identity: stamped on every entry, checked at construction --------

IDENTITY = {"provenance": "admin_ui", "principal": "rv_admin"}


@pytest.mark.parametrize("kwarg", sorted(IDENTITY))
def test_a_nul_in_the_stores_identity_is_refused_at_construction(kwarg: str) -> None:
    redis = RecordingRedis(_seeded_state())
    with pytest.raises(ValueError, match=r"NUL \(0x00\)") as excinfo:
        RuntimeVaultStore(
            redis, key_prefix="wmah", master_key=RAW_MASTER_KEY,
            **{kwarg: _with_nul(IDENTITY[kwarg])},
        )
    assert kwarg in str(excinfo.value)
    assert "\x00" not in str(excinfo.value)
    assert redis.ops == []
    assert redis.stream == []


@pytest.mark.parametrize("kwarg", sorted(IDENTITY))
def test_control_a_clean_identity_is_stamped_on_entries(kwarg: str) -> None:
    redis = RecordingRedis(_seeded_state())
    store = RuntimeVaultStore(
        redis, key_prefix="wmah", master_key=RAW_MASTER_KEY, **{kwarg: IDENTITY[kwarg]}
    )
    asyncio.run(store.list_all_paths())
    assert redis.stream and redis.stream[-1][kwarg] == IDENTITY[kwarg]
