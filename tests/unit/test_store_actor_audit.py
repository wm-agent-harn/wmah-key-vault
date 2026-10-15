"""Actor plumbing, list_all_paths, and prior_active_version on activate (#67).

Every assertion about `actor` comes in a pair: present when the caller supplies one,
ABSENT (not "", not "None") when it does not. The second half is what keeps the CLI and
the runner — which never pass an actor to these calls — emitting the entries they
emitted before.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable

import pytest

from tests.integration._fake_redis import FakeRedis
from wm_runtime_vault.models import RuntimeVaultNotFoundError, RuntimeVaultPermissionError
from wm_runtime_vault.store import RuntimeVaultStore

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
PATH = "prod/wm-lag/DATABASE_URL"
ACTOR = "alice"


class FakeRedisWithStream(FakeRedis):
    def __init__(self, *args: object, **kwargs: object) -> None:
        super().__init__(*args, **kwargs)  # type: ignore[arg-type]
        self.stream: list[dict[str, str]] = []

    async def xadd(self, key: str, fields: dict[str, str]) -> str:
        self.stream.append(dict(fields))
        return f"{len(self.stream)}-0"


async def _write(store: RuntimeVaultStore, path: str, version: str, *, activate: bool) -> None:
    env, service, name = path.split("/")
    await store.write_secret(
        path=path, value=f"value-of-{version}", env=env, service=service,
        secret_name=name, version=version, activate=activate,
    )


def _seeded() -> FakeRedisWithStream:
    redis = FakeRedisWithStream()
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)

    async def seed() -> None:
        await _write(store, PATH, "rv_v1", activate=True)
        await _write(store, "prod/wm-batch/BATCH_TOKEN", "rv_b1", activate=True)
        await _write(store, "dev/wm-lag/DATABASE_URL", "rv_d1", activate=False)

    asyncio.run(seed())
    redis.stream.clear()
    return redis


# --- list_paths / list_secret_versions ----------------------------------------------


def _list(store: RuntimeVaultStore, actor: str | None) -> Awaitable[object]:
    if actor is None:
        return store.list_paths("prod")
    return store.list_paths("prod", actor=actor)


def _inspect(store: RuntimeVaultStore, actor: str | None) -> Awaitable[object]:
    kwargs = {} if actor is None else {"actor": actor}
    return store.list_secret_versions(
        env="prod", service="wm-lag", secret_name="DATABASE_URL", **kwargs
    )


def _list_all(store: RuntimeVaultStore, actor: str | None) -> Awaitable[object]:
    if actor is None:
        return store.list_all_paths()
    return store.list_all_paths(actor=actor)


@pytest.mark.parametrize("call", [_list, _inspect, _list_all], ids=["list", "inspect", "list_all"])
@pytest.mark.parametrize("actor", [ACTOR, None], ids=["with-actor", "without-actor"])
def test_metadata_reads_carry_the_actor_only_when_given(
    call: Callable[[RuntimeVaultStore, str | None], Awaitable[object]],
    actor: str | None,
) -> None:
    redis = _seeded()
    store = RuntimeVaultStore(redis, key_prefix="wmah")  # keyless: these never decrypt

    asyncio.run(call(store, actor))

    assert len(redis.stream) == 1
    entry = redis.stream[0]
    assert entry["event_type"] == "read_access"
    if actor is None:
        assert "actor" not in entry
    else:
        assert entry["actor"] == actor


# --- list_all_paths -----------------------------------------------------------------


def test_list_all_paths_returns_every_path_and_records_an_unscoped_list() -> None:
    redis = _seeded()
    store = RuntimeVaultStore(redis, key_prefix="wmah")  # keyless (no guard needed)

    paths = asyncio.run(store.list_all_paths(actor=ACTOR))

    assert paths == [
        "dev/wm-lag/DATABASE_URL",
        "prod/wm-batch/BATCH_TOKEN",
        "prod/wm-lag/DATABASE_URL",
    ]
    assert len(redis.stream) == 1
    entry = redis.stream[0]
    # Exact key set: prefix must be ABSENT. "" or "*" would read as a prefix that was
    # asked for, and would land in the sink's prefix column as one.
    assert set(entry) == {
        "event_type", "occurred_at", "operation", "outcome", "path_count", "actor",
        "can_decrypt",
    }
    assert entry["operation"] == "list"
    assert entry["outcome"] == "ok"
    assert entry["path_count"] == "3"
    assert entry["can_decrypt"] == "false"


def test_list_all_paths_on_an_empty_vault_still_records_the_answer() -> None:
    redis = FakeRedisWithStream()
    store = RuntimeVaultStore(redis, key_prefix="wmah")

    assert asyncio.run(store.list_all_paths()) == []
    assert [e["path_count"] for e in redis.stream] == ["0"]


def test_list_all_paths_does_not_mutate_state() -> None:
    redis = _seeded()
    before = (
        {k: dict(v) for k, v in redis.state.hashes.items()},
        {k: set(v) for k, v in redis.state.sets.items()},
    )

    asyncio.run(RuntimeVaultStore(redis, key_prefix="wmah").list_all_paths(actor=ACTOR))

    assert (redis.state.hashes, redis.state.sets) == before


# --- permission_denied carries the actor where one is in scope ---------------------


def _denying_redis() -> FakeRedisWithStream:
    # Seeded through an unrestricted fake, then read through one that is denied
    # everything: no path grant and no global-key grant.
    redis = _seeded()
    return FakeRedisWithStream(
        redis.state,
        readable_prefixes=(),
        writable_prefixes=(),
        readable_global_keys=False,
        writable_global_keys=False,
    )


DeniedCall = Callable[[RuntimeVaultStore, str | None], Awaitable[object]]


def _write_denied(store: RuntimeVaultStore, actor: str | None) -> Awaitable[object]:
    return store.write_secret(
        path=PATH, value="never-written", env="prod", service="wm-lag",
        secret_name="DATABASE_URL", version="rv_denied", actor=actor,
    )


def _activate_denied(store: RuntimeVaultStore, actor: str | None) -> Awaitable[object]:
    return store.activate_secret(PATH, "rv_v1", actor=actor)


def _delete_denied(store: RuntimeVaultStore, actor: str | None) -> Awaitable[object]:
    return store.delete_secret(PATH, actor=actor)


def _deactivate_denied(store: RuntimeVaultStore, actor: str | None) -> Awaitable[object]:
    return store.deactivate_secret(PATH, actor=actor)


@pytest.mark.parametrize(
    ("call", "operation"),
    [
        (_list, "list"),
        (_inspect, "inspect"),
        (_list_all, "list"),
        (_write_denied, "write"),
        (_activate_denied, "activate"),
        (_delete_denied, "delete"),
        (_deactivate_denied, "deactivate"),
    ],
    ids=["list", "inspect", "list_all", "write", "activate", "delete", "deactivate"],
)
@pytest.mark.parametrize("actor", [ACTOR, None], ids=["with-actor", "without-actor"])
def test_permission_denied_carries_the_actor_only_when_given(
    call: DeniedCall, operation: str, actor: str | None
) -> None:
    redis = _denying_redis()
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)

    with pytest.raises(RuntimeVaultPermissionError) as excinfo:
        asyncio.run(call(store, actor))

    assert excinfo.value.operation == operation
    assert len(redis.stream) == 1
    denied = redis.stream[0]
    assert denied["event_type"] == "permission_denied"
    assert denied["operation"] == operation
    if actor is None:
        assert "actor" not in denied
    else:
        assert denied["actor"] == actor


def test_denied_list_all_paths_follows_the_guard_convention_for_prefix() -> None:
    """Pinned so the difference is deliberate: the read_access event of list_all_paths
    omits prefix, but its permission_denied event goes through the shared guard, which
    has always written "" for whichever of path/version/prefix the operation lacks."""
    redis = _denying_redis()

    with pytest.raises(RuntimeVaultPermissionError):
        asyncio.run(RuntimeVaultStore(redis, key_prefix="wmah").list_all_paths(actor=ACTOR))

    assert redis.stream[0]["prefix"] == ""


def test_denied_resolution_status_records_the_normalized_version() -> None:
    """resolution_status normalizes its version BEFORE the guard, like every other guarded
    method, so a permission_denied entry never carries the raw argument (#67 review 2R)."""
    redis = _denying_redis()
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)

    with pytest.raises(RuntimeVaultPermissionError):
        asyncio.run(store.resolution_status(PATH, "  rv_v1  "))

    assert len(redis.stream) == 1
    assert redis.stream[0]["event_type"] == "permission_denied"
    assert redis.stream[0]["version"] == "rv_v1"


# --- activate: prior_active_version -------------------------------------------------


def _activations(redis: FakeRedisWithStream) -> list[dict[str, str]]:
    return [e for e in redis.stream if e["event_type"] == "secret_activate"]


def test_activate_records_the_version_it_replaced() -> None:
    redis = FakeRedisWithStream()
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)

    async def scenario() -> None:
        await _write(store, PATH, "rv_v1", activate=False)
        await _write(store, PATH, "rv_v2", activate=False)
        redis.stream.clear()
        await store.activate_secret(PATH, "rv_v1", actor=ACTOR)  # nothing was active
        await store.activate_secret(PATH, "rv_v2", actor=ACTOR)  # rotate
        await store.activate_secret(PATH, "rv_v1", actor=ACTOR)  # roll back
        await store.activate_secret(PATH, "rv_v1", actor=ACTOR)  # re-activate same

    asyncio.run(scenario())

    events = _activations(redis)
    assert [e["version"] for e in events] == ["rv_v1", "rv_v2", "rv_v1", "rv_v1"]
    assert "prior_active_version" not in events[0], "nothing was active: omit, not ''"
    assert [e["prior_active_version"] for e in events[1:]] == ["rv_v1", "rv_v2", "rv_v1"]


def test_activate_after_an_activating_write_names_the_written_version() -> None:
    redis = FakeRedisWithStream()
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)

    async def scenario() -> None:
        await _write(store, PATH, "rv_v1", activate=True)
        await _write(store, PATH, "rv_v2", activate=False)
        redis.stream.clear()
        await store.set_active_version(
            env="prod", service="wm-lag", secret_name="DATABASE_URL", version="rv_v2"
        )

    asyncio.run(scenario())

    (event,) = _activations(redis)
    assert event["active_version"] == "rv_v2"
    assert event["prior_active_version"] == "rv_v1"


def test_a_failed_activation_records_nothing() -> None:
    redis = FakeRedisWithStream()
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)

    async def scenario() -> None:
        await _write(store, PATH, "rv_v1", activate=True)
        redis.stream.clear()
        with pytest.raises(RuntimeVaultNotFoundError):
            await store.activate_secret(PATH, "rv_missing")

    asyncio.run(scenario())

    assert redis.stream == []


# --- write(activate=True): prior_active_version (#77) --------------------------------


def test_an_activating_write_records_the_version_it_replaced() -> None:
    redis = FakeRedisWithStream()
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)

    async def scenario() -> None:
        await _write(store, PATH, "rv_v1", activate=True)  # nothing was active
        await _write(store, PATH, "rv_v2", activate=True)  # rotate in one step
        await store.activate_secret(PATH, "rv_v1", actor=ACTOR)  # roll back
        await _write(store, PATH, "rv_v3", activate=True)  # rotate again

    asyncio.run(scenario())

    events = _activations(redis)
    assert [e["version"] for e in events] == ["rv_v1", "rv_v2", "rv_v1", "rv_v3"]
    assert "prior_active_version" not in events[0], "nothing was active: omit, not ''"
    assert [e["prior_active_version"] for e in events[1:]] == ["rv_v1", "rv_v2", "rv_v1"]
    # The write's own entry keeps its shape: the prior belongs to the activation only.
    assert all("prior_active_version" not in e for e in redis.stream if e["event_type"] == "secret_write")


def test_a_write_without_activation_records_no_activation() -> None:
    redis = _seeded()
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)

    asyncio.run(_write(store, PATH, "rv_v2", activate=False))

    assert [e["event_type"] for e in redis.stream] == ["secret_write"]
    assert redis.stream[0]["active_version"] == "rv_v1"
    assert "prior_active_version" not in redis.stream[0]
