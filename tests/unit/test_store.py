from __future__ import annotations

import asyncio
import json

import pytest

from tests.integration._fake_redis import FakeRedis
from wm_runtime_vault.models import (
    RuntimeVaultCryptoError,
    RuntimeVaultNotFoundError,
    RuntimeVaultVersionConflictError,
)
from wm_runtime_vault.store import (
    ACTIVATE_VERSION_LUA_SHA,
    WRITE_VERSION_LUA_SHA,
    RuntimeVaultStore,
)

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
RUNTIME_SECRET_PATH = "prod/wm-lag/DATABASE_URL"


class FakeRedisWithoutScripts(FakeRedis):
    script_load = None
    evalsha = None


class FakeRedisWithUnexpectedSha(FakeRedis):
    async def script_load(self, script: str) -> str:
        await super().script_load(script)
        return "deadbeef"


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


def test_store_uses_runtime_vault_namespace_and_pinned_evalsha_scripts() -> None:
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
        await store.activate_secret(RUNTIME_SECRET_PATH, "rv_20260627_v1")

        assert store.version_key(RUNTIME_SECRET_PATH, "rv_20260627_v1").startswith("lag:runtime_vault:")
        assert [entry for entry in redis.command_log if entry[0] == "evalsha"] == [
            ("evalsha", WRITE_VERSION_LUA_SHA),
            ("evalsha", ACTIVATE_VERSION_LUA_SHA),
        ]
        assert [entry for entry in redis.command_log if entry[0] == "script_load"] == [
            ("script_load", WRITE_VERSION_LUA_SHA),
            ("script_load", ACTIVATE_VERSION_LUA_SHA),
        ]

    asyncio.run(scenario())


def test_store_rejects_version_conflicts_under_pinned_write_script() -> None:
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


def test_store_requires_pinned_script_support() -> None:
    async def scenario() -> None:
        redis = FakeRedisWithoutScripts()
        store = RuntimeVaultStore(redis, key_prefix="lag", master_key=RAW_MASTER_KEY)

        with pytest.raises(RuntimeError, match="must support script_load and evalsha"):
            await store.write_secret(
                path=RUNTIME_SECRET_PATH,
                value="postgres://user:pass@db/v1",
                env="prod",
                service="wm-lag",
                secret_name="DATABASE_URL",
                version="rv_20260627_v1",
            )

    asyncio.run(scenario())


def test_store_rejects_unexpected_loaded_sha() -> None:
    async def scenario() -> None:
        redis = FakeRedisWithUnexpectedSha()
        store = RuntimeVaultStore(redis, key_prefix="lag", master_key=RAW_MASTER_KEY)

        with pytest.raises(RuntimeError, match="unexpected sha"):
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
