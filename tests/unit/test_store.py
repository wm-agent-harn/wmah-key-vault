from __future__ import annotations

import asyncio
import json
from collections import defaultdict
from typing import Any

import pytest

from wm_runtime_vault.models import RuntimeVaultCryptoError, RuntimeVaultNotFoundError, RuntimeVaultVersionConflictError
from wm_runtime_vault.store import RuntimeVaultStore

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
RUNTIME_SECRET_PATH = "prod/wm-lag/DATABASE_URL"


class FakeRedis:
    def __init__(self) -> None:
        self.hashes: dict[str, dict[str, str]] = defaultdict(dict)
        self.sets: dict[str, set[str]] = defaultdict(set)

    async def exists(self, key: str) -> int:
        return int(key in self.hashes)

    async def hset(self, key: str, mapping: dict[str, str]) -> int:
        self.hashes[key].update(mapping)
        return len(mapping)

    async def hsetnx(self, key: str, field: str, value: str) -> int:
        bucket = self.hashes[key]
        if field in bucket:
            return 0
        bucket[field] = value
        return 1

    async def hgetall(self, key: str) -> dict[str, str]:
        return dict(self.hashes.get(key, {}))

    async def sadd(self, key: str, *values: str) -> int:
        self.sets[key].update(values)
        return len(values)

    async def smembers(self, key: str) -> set[str]:
        return set(self.sets.get(key, set()))

    async def srem(self, key: str, *values: str) -> int:
        bucket = self.sets.get(key)
        if bucket is None:
            return 0
        removed = 0
        for value in values:
            if value in bucket:
                bucket.remove(value)
                removed += 1
        if not bucket:
            self.sets.pop(key, None)
        return removed

    async def delete(self, *keys: str) -> int:
        removed = 0
        for key in keys:
            if key in self.hashes:
                self.hashes.pop(key, None)
                removed += 1
            if key in self.sets:
                self.sets.pop(key, None)
                removed += 1
        return removed



class FakeRedisWithoutHsetnx(FakeRedis):
    hsetnx = None



class FailOnceOnPathMetaWriteRedis(FakeRedis):
    def __init__(self) -> None:
        super().__init__()
        self.failed = False

    async def hset(self, key: str, mapping: dict[str, str]) -> int:
        if not self.failed and key.endswith(":meta"):
            self.failed = True
            raise RuntimeError("simulated path meta write failure")
        return await super().hset(key, mapping)


class FailPathWriteAfterConcurrentSuccessRedis(FakeRedis):
    def __init__(self) -> None:
        super().__init__()
        self.failed = False
        self.concurrent_store: RuntimeVaultStore | None = None

    async def hset(self, key: str, mapping: dict[str, str]) -> int:
        if not self.failed and key.endswith(":meta"):
            self.failed = True
            assert self.concurrent_store is not None
            await self.concurrent_store.write_secret(
                path=RUNTIME_SECRET_PATH,
                value="postgres://user:pass@db/v2",
                env="prod",
                service="wm-lag",
                secret_name="DATABASE_URL",
                version="rv_concurrent_success_v2",
                activate=True,
                actor="second-writer",
            )
            raise RuntimeError("simulated concurrent path meta write failure")
        return await super().hset(key, mapping)


def test_store_round_trip_requires_activation_for_latest_reads() -> None:
    async def scenario() -> None:
        redis = FakeRedis()
        store = RuntimeVaultStore(redis, key_prefix="lag", master_key=RAW_MASTER_KEY)

        first = await store.write_secret(
            path=RUNTIME_SECRET_PATH,
            value="postgres://user:pass@db/v1",
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_20260627_v1",
            activate=False,
        )
        assert first.is_active is False
        assert await store.get_activation(RUNTIME_SECRET_PATH) is None
        with pytest.raises(RuntimeVaultNotFoundError, match="runtime vault secret not found"):
            await store.read_latest(RUNTIME_SECRET_PATH)

        activation = await store.activate_secret(RUNTIME_SECRET_PATH, "rv_20260627_v1")
        assert activation.version == "rv_20260627_v1"

        resolved = await store.read_latest(RUNTIME_SECRET_PATH)
        assert resolved.value == "postgres://user:pass@db/v1"
        assert resolved.is_active is True

        versions = await store.list_secret_versions(
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
        )
        assert [item.version for item in versions] == ["rv_20260627_v1"]
        assert versions[0].is_active is True

    asyncio.run(scenario())



def test_store_uses_runtime_vault_namespace_and_rejects_version_conflicts() -> None:
    async def scenario() -> None:
        redis = FakeRedis()
        store = RuntimeVaultStore(redis, key_prefix="lag", master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path=RUNTIME_SECRET_PATH,
            value="postgres://user:pass@db/v1",
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_20260627_v1",
        )
        assert store.version_key(RUNTIME_SECRET_PATH, "rv_20260627_v1").startswith("lag:runtime_vault:")
        with pytest.raises(RuntimeVaultVersionConflictError, match="runtime vault version already exists"):
            await store.write_secret(
                path=RUNTIME_SECRET_PATH,
                value="postgres://user:pass@db/v2",
                env="prod",
                service="wm-lag",
                secret_name="DATABASE_URL",
                version="rv_20260627_v1",
            )

    asyncio.run(scenario())


def test_store_cleans_up_failed_partial_writes_and_allows_retry() -> None:
    async def scenario() -> None:
        redis = FailOnceOnPathMetaWriteRedis()
        store = RuntimeVaultStore(redis, key_prefix="lag", master_key=RAW_MASTER_KEY)

        with pytest.raises(RuntimeError, match="simulated path meta write failure"):
            await store.write_secret(
                path=RUNTIME_SECRET_PATH,
                value="postgres://user:pass@db/v1",
                env="prod",
                service="wm-lag",
                secret_name="DATABASE_URL",
                version="rv_partial_cleanup_v1",
            )

        version_key = store.version_key(RUNTIME_SECRET_PATH, "rv_partial_cleanup_v1")
        assert version_key not in redis.hashes
        assert "rv_partial_cleanup_v1" not in await redis.smembers(store.path_versions_key(RUNTIME_SECRET_PATH))

        secret = await store.write_secret(
            path=RUNTIME_SECRET_PATH,
            value="postgres://user:pass@db/v1",
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_partial_cleanup_v1",
        )
        assert secret.version == "rv_partial_cleanup_v1"
        versions = await store.list_secret_versions(
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
        )
        assert [item.version for item in versions] == ["rv_partial_cleanup_v1"]

    asyncio.run(scenario())


def test_failed_write_cleanup_preserves_concurrent_successful_updates() -> None:
    async def scenario() -> None:
        redis = FailPathWriteAfterConcurrentSuccessRedis()
        first_store = RuntimeVaultStore(redis, key_prefix="lag", master_key=RAW_MASTER_KEY)
        concurrent_store = RuntimeVaultStore(redis, key_prefix="lag", master_key=RAW_MASTER_KEY)
        redis.concurrent_store = concurrent_store

        with pytest.raises(RuntimeError, match="simulated concurrent path meta write failure"):
            await first_store.write_secret(
                path=RUNTIME_SECRET_PATH,
                value="postgres://user:pass@db/v1",
                env="prod",
                service="wm-lag",
                secret_name="DATABASE_URL",
                version="rv_failed_cleanup_v1",
                activate=True,
                actor="first-writer",
            )

        activation = await concurrent_store.get_activation(RUNTIME_SECRET_PATH)
        assert activation is not None
        assert activation.version == "rv_concurrent_success_v2"
        resolved = await concurrent_store.read_latest(RUNTIME_SECRET_PATH)
        assert resolved.version == "rv_concurrent_success_v2"
        assert resolved.is_active is True
        assert RUNTIME_SECRET_PATH in await redis.smembers(first_store.all_paths_key)
        versions = await concurrent_store.list_secret_versions(
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
        )
        assert [item.version for item in versions] == ["rv_concurrent_success_v2"]
        assert versions[0].is_active is True

    asyncio.run(scenario())


def test_store_requires_atomic_hsetnx_support() -> None:
    async def scenario() -> None:
        redis = FakeRedisWithoutHsetnx()
        store = RuntimeVaultStore(redis, key_prefix="lag", master_key=RAW_MASTER_KEY)

        with pytest.raises(RuntimeError, match="must support hsetnx"):
            await store.write_secret(
                path=RUNTIME_SECRET_PATH,
                value="postgres://user:pass@db/v1",
                env="prod",
                service="wm-lag",
                secret_name="DATABASE_URL",
                version="rv_20260627_v1",
            )

    asyncio.run(scenario())



def test_store_rejects_path_and_metadata_mismatch() -> None:
    async def scenario() -> None:
        redis = FakeRedis()
        store = RuntimeVaultStore(redis, key_prefix="lag", master_key=RAW_MASTER_KEY)
        with pytest.raises(ValueError, match="path and metadata must refer to the same secret"):
            await store.write_secret(
                path=RUNTIME_SECRET_PATH,
                value="postgres://user:pass@db/v1",
                env="prod",
                service="other-service",
                secret_name="DATABASE_URL",
                version="rv_20260627_v1",
            )

    asyncio.run(scenario())


def test_store_rejects_non_canonical_segment_shapes() -> None:
    async def scenario() -> None:
        redis = FakeRedis()
        store = RuntimeVaultStore(redis, key_prefix="lag", master_key=RAW_MASTER_KEY)
        with pytest.raises(ValueError, match="exactly env/service/secret_name"):
            await store.write_secret(
                path="prod/wm-lag/DATABASE_URL/extra",
                value="postgres://user:pass@db/v1",
                env="prod",
                service="wm-lag",
                secret_name="DATABASE_URL",
                version="rv_20260627_v1",
            )
        with pytest.raises(ValueError, match="must not contain '/'"):
            await store.write_secret(
                path=RUNTIME_SECRET_PATH,
                value="postgres://user:pass@db/v1",
                env="prod",
                service="wm-lag",
                secret_name="DATABASE/URL",
                version="rv_20260627_v1",
            )

    asyncio.run(scenario())


def test_store_rejects_invalid_env_service_and_version_inputs() -> None:
    async def scenario() -> None:
        redis = FakeRedis()
        store = RuntimeVaultStore(redis, key_prefix="lag", master_key=RAW_MASTER_KEY)
        with pytest.raises(ValueError, match="env must not contain '/'"):
            await store.write_secret(
                path=RUNTIME_SECRET_PATH,
                value="postgres://user:pass@db/v1",
                env="prod/east",
                service="wm-lag",
                secret_name="DATABASE_URL",
                version="rv_20260627_v1",
            )
        with pytest.raises(ValueError, match="service must not contain '/'"):
            await store.write_secret(
                path=RUNTIME_SECRET_PATH,
                value="postgres://user:pass@db/v1",
                env="prod",
                service="wm/lag",
                secret_name="DATABASE_URL",
                version="rv_20260627_v1",
            )
        with pytest.raises(ValueError, match="specific runtime vault version cannot be 'latest'"):
            await store.write_secret(
                path=RUNTIME_SECRET_PATH,
                value="postgres://user:pass@db/v1",
                env="prod",
                service="wm-lag",
                secret_name="DATABASE_URL",
                version="latest",
            )
        with pytest.raises(ValueError, match="version must not contain '/'"):
            await store.write_secret(
                path=RUNTIME_SECRET_PATH,
                value="postgres://user:pass@db/v1",
                env="prod",
                service="wm-lag",
                secret_name="DATABASE_URL",
                version="rv/20260627",
            )

    asyncio.run(scenario())



def test_store_detects_metadata_tamper() -> None:
    async def scenario() -> None:
        redis = FakeRedis()
        store = RuntimeVaultStore(redis, key_prefix="lag", master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path=RUNTIME_SECRET_PATH,
            value="postgres://user:pass@db/v1",
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_20260627_v1",
            activate=True,
        )
        record_key = store.version_key(RUNTIME_SECRET_PATH, "rv_20260627_v1")
        envelope = json.loads(redis.hashes[record_key]["envelope"])
        envelope["aad"]["service"] = "other-service"
        redis.hashes[record_key]["envelope"] = json.dumps(envelope, sort_keys=True, separators=(",", ":"))
        with pytest.raises(RuntimeVaultCryptoError, match="runtime vault decryption failed"):
            await store.read_version(RUNTIME_SECRET_PATH, "rv_20260627_v1")

    asyncio.run(scenario())


def test_store_rejects_replayed_record_under_wrong_version_key() -> None:
    async def scenario() -> None:
        redis = FakeRedis()
        store = RuntimeVaultStore(redis, key_prefix="lag", master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path=RUNTIME_SECRET_PATH,
            value="postgres://user:pass@db/v1",
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_20260627_v1",
            activate=True,
        )
        source_key = store.version_key(RUNTIME_SECRET_PATH, "rv_20260627_v1")
        replay_key = store.version_key(RUNTIME_SECRET_PATH, "rv_20260627_v2")
        redis.hashes[replay_key] = dict(redis.hashes[source_key])
        with pytest.raises(RuntimeVaultCryptoError, match="runtime vault decryption failed"):
            await store.read_version(RUNTIME_SECRET_PATH, "rv_20260627_v2")

    asyncio.run(scenario())
