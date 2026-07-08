from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from tests.integration._fake_redis import FakeRedis, SharedRedisState, runner_env
from wm_runtime_vault.bootstrap import RuntimeVaultRunnerError, prepare_runtime_vault_command
from wm_runtime_vault.models import RuntimeVaultPermissionError
from wm_runtime_vault.store import RuntimeVaultStore

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"


@pytest.mark.parametrize(
    ("allowed_prefixes", "manifest_path", "should_pass"),
    [
        (("prod/wm-lag/",), "prod/wm-lag/DATABASE_URL", True),
        (("prod/wm-lag",), "prod/wm-lag/DATABASE_URL", True),
        (("prod/wm-lag",), "prod/wm-lag-admin/DATABASE_URL", False),
        (("prod/wm-batch/",), "prod/wm-batch/BATCH_TOKEN", True),
        (("prod/wm-batch/",), "prod/wm-lag/DATABASE_URL", False),
    ],
)
def test_admin_gateway_and_batch_profiles_respect_acl_boundaries(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    allowed_prefixes: tuple[str, ...],
    manifest_path: str,
    should_pass: bool,
) -> None:
    async def scenario() -> None:
        provenance = "batch_bootstrap" if any("wm-batch" in prefix for prefix in allowed_prefixes) else "gateway_bootstrap"
        username = "rv_batch" if provenance == "batch_bootstrap" else "rv_gateway"
        state = SharedRedisState()
        admin_redis = FakeRedis(state, readable_prefixes=("prod/",), writable_prefixes=("prod/",))
        store = RuntimeVaultStore(admin_redis, key_prefix="lag", master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path="prod/wm-lag/DATABASE_URL",
            value="postgres://wm-lag@db/v1",
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_g005_lag",
            activate=True,
        )
        await store.write_secret(
            path="prod/wm-batch/BATCH_TOKEN",
            value="batch-token-v1",
            env="prod",
            service="wm-batch",
            secret_name="BATCH_TOKEN",
            version="rv_g005_batch",
            activate=True,
        )
        versions = await store.list_secret_versions(
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
        )
        assert versions[0].is_active is True

        manifest = tmp_path / "runtime-vault.yaml"
        manifest.write_text(f"SECRET_VALUE:\n  path: {manifest_path}\n", encoding="utf-8")
        monkeypatch.setattr("wm_runtime_vault.bootstrap.load_master_key", lambda **_kwargs: RAW_MASTER_KEY)
        redis_factory = lambda _url: FakeRedis(
            state,
            readable_prefixes=allowed_prefixes,
            writable_prefixes=(),
            username=username,
        )

        if should_pass:
            prepared = await prepare_runtime_vault_command(
                redis_url="redis://example/0",
                redis_key_prefix="lag",
                manifest_path=str(manifest),
                argv=["python3", "-c", "print('ok')"],
                master_key_fd=3,
                base_env=runner_env(provenance=provenance),
                redis_client_factory=redis_factory,
            )
            assert prepared.env["SECRET_VALUE"]
        else:
            with pytest.raises(RuntimeVaultRunnerError, match="permission denied"):
                await prepare_runtime_vault_command(
                    redis_url="redis://example/0",
                    redis_key_prefix="lag",
                    manifest_path=str(manifest),
                    argv=["python3", "-c", "print('ok')"],
                    master_key_fd=3,
                    base_env=runner_env(provenance=provenance),
                    redis_client_factory=redis_factory,
                )

    asyncio.run(scenario())


def test_bootstrap_profiles_cannot_write_or_activate_and_admin_can_inspect() -> None:
    async def scenario() -> None:
        state = SharedRedisState()
        admin_store = RuntimeVaultStore(
            FakeRedis(state, readable_prefixes=("prod/",), writable_prefixes=("prod/",)),
            key_prefix="lag",
            master_key=RAW_MASTER_KEY,
        )
        await admin_store.write_secret(
            path="prod/wm-lag/DATABASE_URL",
            value="postgres://wm-lag@db/v1",
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_acl_v1",
            activate=True,
        )

        gateway_store = RuntimeVaultStore(
            FakeRedis(state, readable_prefixes=("prod/wm-lag/",), writable_prefixes=()),
            key_prefix="lag",
            master_key=RAW_MASTER_KEY,
        )
        versions = await gateway_store.list_secret_versions(
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
        )
        assert versions[0].version == "rv_acl_v1"
        with pytest.raises(RuntimeVaultPermissionError):
            await gateway_store.write_secret(
                path="prod/wm-lag/ANOTHER_SECRET",
                value="value",
                env="prod",
                service="wm-lag",
                secret_name="ANOTHER_SECRET",
                version="rv_acl_v2",
            )
        with pytest.raises(RuntimeVaultPermissionError):
            await gateway_store.activate_secret("prod/wm-lag/DATABASE_URL", "rv_acl_v1")

        batch_store = RuntimeVaultStore(
            FakeRedis(state, readable_prefixes=("prod/wm-batch/",), writable_prefixes=()),
            key_prefix="lag",
            master_key=RAW_MASTER_KEY,
        )
        with pytest.raises(RuntimeVaultPermissionError):
            await batch_store.list_secret_versions(
                env="prod",
                service="wm-lag",
                secret_name="DATABASE_URL",
            )

    asyncio.run(scenario())
