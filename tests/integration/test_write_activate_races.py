from __future__ import annotations

import asyncio

from wm_runtime_vault.models import RuntimeVaultVersionConflictError
from wm_runtime_vault.store import RuntimeVaultStore
from tests.integration._fake_redis import FakeRedis, SharedRedisState

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
PATH = "prod/wm-lag/DATABASE_URL"



def test_concurrent_same_version_writes_allow_only_one_winner() -> None:
    async def scenario() -> None:
        state = SharedRedisState()
        gate = {"count": 0, "event": asyncio.Event()}

        async def before_op(mode: str, key: str) -> None:
            if mode != "write" or ":version:" not in key:
                return
            gate["count"] += 1
            if gate["count"] == 2:
                gate["event"].set()
            await gate["event"].wait()

        redis = FakeRedis(state, before_op_hook=before_op)
        store = RuntimeVaultStore(redis, key_prefix="lag", master_key=RAW_MASTER_KEY)

        async def write(value: str):
            try:
                await store.write_secret(
                    path=PATH,
                    value=value,
                    env="prod",
                    service="wm-lag",
                    secret_name="DATABASE_URL",
                    version="rv_race_v1",
                )
                return "ok"
            except RuntimeVaultVersionConflictError:
                return "conflict"

        results = await asyncio.gather(write("v1"), write("v2"))
        assert sorted(results) == ["conflict", "ok"]

    asyncio.run(scenario())



def test_concurrent_activation_keeps_a_coherent_active_pointer() -> None:
    async def scenario() -> None:
        state = SharedRedisState()
        gate = {"count": 0, "event": asyncio.Event()}

        async def before_op(mode: str, key: str) -> None:
            if mode != "write" or not key.endswith(":active"):
                return
            gate["count"] += 1
            if gate["count"] == 2:
                gate["event"].set()
            await gate["event"].wait()

        redis = FakeRedis(state, before_op_hook=before_op)
        store = RuntimeVaultStore(redis, key_prefix="lag", master_key=RAW_MASTER_KEY)
        await store.write_secret(path=PATH, value="v1", env="prod", service="wm-lag", secret_name="DATABASE_URL", version="rv_race_v1")
        await store.write_secret(path=PATH, value="v2", env="prod", service="wm-lag", secret_name="DATABASE_URL", version="rv_race_v2")

        await asyncio.gather(
            store.activate_secret(PATH, "rv_race_v1"),
            store.activate_secret(PATH, "rv_race_v2"),
        )

        activation = await store.get_activation(PATH)
        assert activation is not None
        assert activation.version in {"rv_race_v1", "rv_race_v2"}
        versions = await store.list_secret_versions(env="prod", service="wm-lag", secret_name="DATABASE_URL")
        active_versions = [item.version for item in versions if item.is_active]
        assert active_versions == [activation.version]

    asyncio.run(scenario())



class _FakeRedisWithStream(FakeRedis):
    def __init__(self, *args: object, **kwargs: object) -> None:
        super().__init__(*args, **kwargs)  # type: ignore[arg-type]
        self.stream: list[dict[str, str]] = []

    async def xadd(self, key: str, fields: dict[str, str]) -> str:
        self.stream.append(dict(fields))
        return f"{len(self.stream)}-0"


def test_an_activating_write_records_the_version_it_replaced_under_a_racing_activate() -> None:
    """Before each Redis operation of write_secret, another client activates rv_race_v2.

    The fake's script is not atomic, so the racer can land anywhere in it — but always
    before the pointer is moved, since that is the script's last step. The write therefore
    replaces rv_race_v2 every time, and must record that rather than rv_race_v1, the version
    that was active when the call began. The real script is raced in
    test_real_redis_write_activate.py, where nothing can land inside it.
    """

    async def attempt(before_op: int | None) -> int:
        state = SharedRedisState()
        racer = _FakeRedisWithStream(state)
        racing_store = RuntimeVaultStore(racer, key_prefix="lag", master_key=RAW_MASTER_KEY)
        for version, activate in (("rv_race_v1", True), ("rv_race_v2", False)):
            await racing_store.write_secret(
                path=PATH, value=version, env="prod", service="wm-lag",
                secret_name="DATABASE_URL", version=version, activate=activate,
            )
        ops = {"count": 0, "raced": False}

        async def race(mode: str, key: str) -> None:
            if ops["count"] == before_op:
                await racing_store.activate_secret(PATH, "rv_race_v2")
                ops["raced"] = True
            ops["count"] += 1

        writer = _FakeRedisWithStream(state, before_op_hook=race)
        store = RuntimeVaultStore(writer, key_prefix="lag", master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path=PATH, value="rv_race_v3", env="prod", service="wm-lag",
            secret_name="DATABASE_URL", version="rv_race_v3", activate=True,
        )

        (recorded,) = [e for e in writer.stream if e["event_type"] == "secret_activate"]
        activation = await racing_store.get_activation(PATH)
        assert activation is not None and activation.version == "rv_race_v3"
        if before_op is None:
            assert recorded["prior_active_version"] == "rv_race_v1"
        else:
            assert ops["raced"], f"the racing activate never ran before operation {before_op}"
            assert recorded["prior_active_version"] == "rv_race_v2", before_op
            raced = [e for e in racer.stream if e["event_type"] == "secret_activate"][-1]
            assert raced["prior_active_version"] == "rv_race_v1", before_op
        return ops["count"]

    async def scenario() -> None:
        operations = await attempt(None)
        assert operations, "write_secret touched no key at all"
        for before_op in range(operations):
            await attempt(before_op)

    asyncio.run(scenario())
