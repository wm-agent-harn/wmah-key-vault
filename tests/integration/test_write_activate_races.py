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
