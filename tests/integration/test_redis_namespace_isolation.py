from __future__ import annotations

import asyncio

from wm_runtime_vault.store import RuntimeVaultStore
from tests.integration._fake_redis import FakeRedis, SharedRedisState

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"



def test_runtime_vault_operations_do_not_collide_with_existing_lag_keys() -> None:
    async def scenario() -> None:
        state = SharedRedisState()
        state.hashes["lag:secret:kid-123"] = {"verifier": "abc"}
        state.hashes["lag:scope:team-a:active"] = {"kid": "kid-123"}
        state.hashes["lag:usage:stream"] = {"event": "usage"}
        original_hashes = {key: dict(value) for key, value in state.hashes.items()}

        redis = FakeRedis(state)
        store = RuntimeVaultStore(redis, key_prefix="lag", master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path="prod/wm-lag/DATABASE_URL",
            value="postgres://user:pass@db/v1",
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_namespace_v1",
            activate=True,
        )

        assert state.hashes["lag:secret:kid-123"] == original_hashes["lag:secret:kid-123"]
        assert state.hashes["lag:scope:team-a:active"] == original_hashes["lag:scope:team-a:active"]
        assert state.hashes["lag:usage:stream"] == original_hashes["lag:usage:stream"]

        new_hash_keys = set(state.hashes) - set(original_hashes)
        assert new_hash_keys
        assert all(":runtime_vault:" in key for key in new_hash_keys)
        new_set_keys = set(state.sets)
        assert new_set_keys
        assert all(":runtime_vault:" in key for key in new_set_keys)

    asyncio.run(scenario())
