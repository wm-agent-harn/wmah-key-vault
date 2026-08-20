from __future__ import annotations

import asyncio
import json

import pytest

from tests.integration._fake_redis import FakeRedis
from wm_runtime_vault.models import (
    RuntimeVaultCryptoError,
    RuntimeVaultNoActiveVersionError,
    RuntimeVaultNotFoundError,
    RuntimeVaultVersionConflictError,
)
from wm_runtime_vault.store import (
    ACTIVATE_VERSION_LUA_SHA,
    DELETE_SECRET_LUA_SHA,
    WRITE_VERSION_LUA_SHA,
    RuntimeVaultStore,
    canonical_runtime_vault_prefix,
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
        # Written but not activated is NOT "not found": the value is stored and
        # decryptable. Saying "not found" sends the operator after a write that
        # in fact succeeded.
        with pytest.raises(RuntimeVaultNoActiveVersionError) as excinfo:
            await store.read_latest(RUNTIME_SECRET_PATH)
        assert "has no active version" in str(excinfo.value)
        assert "not found" not in str(excinfo.value)
        assert "activate" in str(excinfo.value)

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


def test_store_lists_paths_by_prefix() -> None:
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
        await store.write_secret(
            path="prod/wm-lag/API_TOKEN",
            value="api-token-v1",
            env="prod",
            service="wm-lag",
            secret_name="API_TOKEN",
            version="rv_20260627_api_v1",
        )
        await store.write_secret(
            path="prod/wm-batch/BATCH_TOKEN",
            value="batch-token-v1",
            env="prod",
            service="wm-batch",
            secret_name="BATCH_TOKEN",
            version="rv_20260627_batch_v1",
        )

        assert canonical_runtime_vault_prefix(" prod/wm-lag ") == "prod/wm-lag"
        assert await store.list_paths("prod/wm-lag") == [
            "prod/wm-lag/API_TOKEN",
            "prod/wm-lag/DATABASE_URL",
        ]
        assert await store.list_paths("prod") == [
            "prod/wm-batch/BATCH_TOKEN",
            "prod/wm-lag/API_TOKEN",
            "prod/wm-lag/DATABASE_URL",
        ]

    asyncio.run(scenario())


def test_store_delete_secret_uses_pinned_evalsha_script() -> None:
    async def scenario() -> None:
        redis = FakeRedis()
        store = RuntimeVaultStore(redis, key_prefix="lag", master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path=RUNTIME_SECRET_PATH,
            value="postgres://user:pass@db/v1",
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv delete v1",
            activate=True,
        )
        await store.write_secret(
            path=RUNTIME_SECRET_PATH,
            value="postgres://user:pass@db/v2",
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_delete_v2",
            activate=False,
        )

        deletion = await store.delete_secret(RUNTIME_SECRET_PATH)

        assert deletion.path == RUNTIME_SECRET_PATH
        assert deletion.deleted_versions == ("rv delete v1", "rv_delete_v2")
        assert deletion.active_version == "rv delete v1"
        with pytest.raises(RuntimeVaultNotFoundError, match="runtime vault secret not found"):
            await store.read_latest(RUNTIME_SECRET_PATH)
        assert await store.list_paths("prod/wm-lag") == []
        assert ("evalsha", DELETE_SECRET_LUA_SHA) in redis.command_log
        assert ("script_load", DELETE_SECRET_LUA_SHA) in redis.command_log

    asyncio.run(scenario())


def test_store_delete_secret_cleans_stale_path_index_entries() -> None:
    async def scenario() -> None:
        redis = FakeRedis()
        store = RuntimeVaultStore(redis, key_prefix="lag", master_key=RAW_MASTER_KEY)
        stale_path = "prod/wm-lag/STALE_ONLY"
        await redis.sadd(store.all_paths_key, stale_path)

        assert await store.list_paths("prod/wm-lag") == [stale_path]

        deletion = await store.delete_secret(stale_path)

        assert deletion.path == stale_path
        assert deletion.deleted_versions == ()
        assert deletion.active_version is None
        assert await store.list_paths("prod/wm-lag") == []
        with pytest.raises(RuntimeVaultNotFoundError, match="runtime vault secret not found"):
            await store.delete_secret(stale_path)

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


def test_store_rejects_invalid_prefix_shape() -> None:
    with pytest.raises(ValueError, match="env or env/service or env/service/secret_name"):
        canonical_runtime_vault_prefix("prod/wm-lag/DATABASE_URL/extra")
    with pytest.raises(ValueError, match="prefix is required"):
        canonical_runtime_vault_prefix(" / ")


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


def test_resolution_status_reports_decrypt_failed_and_active_version_missing() -> None:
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
        assert await store.resolution_status(RUNTIME_SECRET_PATH) == "ok"
        assert await store.resolution_status(RUNTIME_SECRET_PATH, "rv_20260627_v1") == "ok"

        wrong_key_store = RuntimeVaultStore(redis, key_prefix="lag", master_key=b"fedcba9876543210fedcba9876543210")
        assert await wrong_key_store.resolution_status(RUNTIME_SECRET_PATH) == "decrypt_failed"
        assert await wrong_key_store.resolution_status(RUNTIME_SECRET_PATH, "rv_20260627_v1") == "decrypt_failed"

        del redis.hashes[store.version_key(RUNTIME_SECRET_PATH, "rv_20260627_v1")]
        assert await store.resolution_status(RUNTIME_SECRET_PATH) == "active_version_missing"

    asyncio.run(scenario())


def test_read_latest_separates_absent_path_from_unactivated_path() -> None:
    """The two failures must not share a message.

    resolution_status() has always reported them as distinct reasons; this pins
    the read path to the same distinction so `get` and `env check` agree.
    """

    async def scenario() -> None:
        redis = FakeRedis()
        store = RuntimeVaultStore(redis, key_prefix="lag", master_key=RAW_MASTER_KEY)

        # (a) nothing was ever written -> genuinely not found
        with pytest.raises(RuntimeVaultNotFoundError) as absent:
            await store.read_latest(RUNTIME_SECRET_PATH)
        assert "runtime vault secret not found" in str(absent.value)
        assert not isinstance(absent.value, RuntimeVaultNoActiveVersionError)
        assert await store.resolution_status(RUNTIME_SECRET_PATH) == "path_not_found"

        # (b) written, never activated -> exists, but nothing is active
        await store.write_secret(
            path=RUNTIME_SECRET_PATH,
            value="postgres://user:pass@db/v1",
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_20260627_v1",
            activate=False,
        )
        with pytest.raises(RuntimeVaultNoActiveVersionError):
            await store.read_latest(RUNTIME_SECRET_PATH)
        assert await store.resolution_status(RUNTIME_SECRET_PATH) == "no_active_version"

    asyncio.run(scenario())


def test_unactivated_version_stays_readable_by_explicit_version() -> None:
    """Regression guard: the fix changes the message, not what is reachable.

    `get --version` on an unactivated version is what proves the value is there,
    so it must keep working -- it is the evidence that "not found" was wrong.
    """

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
            activate=False,
        )

        resolved = await store.read_version(RUNTIME_SECRET_PATH, "rv_20260627_v1")
        assert resolved.value == "postgres://user:pass@db/v1"
        assert resolved.is_active is False


    asyncio.run(scenario())


def test_no_active_version_still_classifies_as_not_found_for_the_runner() -> None:
    """The bootstrap runner must keep failing closed on an unactivated binding.

    It classifies on RuntimeVaultNotFoundError, so the new error subclasses it:
    the operator-facing wording improves without loosening the runner.
    """
    from wm_runtime_vault.bootstrap import _classify_resolution_error

    assert issubclass(RuntimeVaultNoActiveVersionError, RuntimeVaultNotFoundError)
    assert _classify_resolution_error(
        RuntimeVaultNoActiveVersionError(RUNTIME_SECRET_PATH)
    ) == "not_found"


def test_orphaned_version_name_does_not_earn_the_activate_advice() -> None:
    """A version name can outlive the hash it points at.

    The advice "activate one with --version <v>" is only true when some version
    still reads back. In the orphaned state both commands the message names --
    `inspect` and `activate` -- report the path as missing, so `get` must say the
    same rather than send the operator after a version that cannot be activated.
    """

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
            activate=False,
        )

        # The name survives in the versions set; the record it points at does not.
        await redis.delete(store.version_key(RUNTIME_SECRET_PATH, "rv_20260627_v1"))

        with pytest.raises(RuntimeVaultNotFoundError) as excinfo:
            await store.read_latest(RUNTIME_SECRET_PATH)
        assert not isinstance(excinfo.value, RuntimeVaultNoActiveVersionError)
        assert "activate" not in str(excinfo.value)

    asyncio.run(scenario())
