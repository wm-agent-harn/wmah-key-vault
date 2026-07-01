from __future__ import annotations

import asyncio
import logging
from pathlib import Path

import pytest

from tests.integration._fake_redis import FakeRedis, SharedRedisState, runner_env
from wm_runtime_vault.bootstrap import RuntimeVaultRunnerError, prepare_runtime_vault_command
from wm_runtime_vault.models import RuntimeVaultCryptoError
from wm_runtime_vault.store import RuntimeVaultStore

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
OTHER_MASTER_KEY = b"abcdef0123456789abcdef0123456789"
PATH = "prod/wm-lag/DATABASE_URL"


class ClosingRedis(FakeRedis):
    async def aclose(self) -> None:
        raise RuntimeError("close failed")



def test_malformed_manifest_is_rejected(tmp_path: Path) -> None:
    manifest = tmp_path / "bad.yaml"
    manifest.write_text("BAD\n  path: missing-colon\n", encoding="utf-8")
    with pytest.raises(RuntimeVaultRunnerError, match="failed to parse runtime vault manifest"):
        prepare = load_prepare(manifest)
        asyncio.run(prepare)



def test_wrong_master_key_fails_closed() -> None:
    async def scenario() -> None:
        state = SharedRedisState()
        writer = RuntimeVaultStore(FakeRedis(state), key_prefix="lag", master_key=RAW_MASTER_KEY)
        await writer.write_secret(
            path=PATH,
            value="postgres://user:pass@db/v1",
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_wrong_key_v1",
            activate=True,
        )
        reader = RuntimeVaultStore(FakeRedis(state), key_prefix="lag", master_key=OTHER_MASTER_KEY)
        with pytest.raises(RuntimeVaultCryptoError, match="runtime vault decryption failed"):
            await reader.read_latest(PATH)

    asyncio.run(scenario())



def test_generic_redis_failure_is_wrapped(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    async def scenario() -> None:
        state = SharedRedisState()
        writer = RuntimeVaultStore(FakeRedis(state), key_prefix="lag", master_key=RAW_MASTER_KEY)
        await writer.write_secret(
            path=PATH,
            value="postgres://user:pass@db/v1",
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_failure_v1",
            activate=True,
        )
        manifest = tmp_path / "runtime-vault.yaml"
        manifest.write_text("DATABASE_URL:\n  path: prod/wm-lag/DATABASE_URL\n", encoding="utf-8")
        monkeypatch.setattr("wm_runtime_vault.bootstrap.load_master_key", lambda **_kwargs: RAW_MASTER_KEY)
        with pytest.raises(RuntimeVaultRunnerError, match="runtime vault redis operation failed"):
            await prepare_runtime_vault_command(
                redis_url="redis://example/0",
                redis_key_prefix="lag",
                manifest_path=str(manifest),
                argv=["python3", "-c", "print('ok')"],
                master_key_fd=3,
                base_env=runner_env(),
                redis_client_factory=lambda _url: FakeRedis(state, fail_key_predicate=lambda mode, key: mode == 'read' and key.endswith(':active')),
            )

    asyncio.run(scenario())


def test_partial_read_failure_after_active_lookup_is_wrapped(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    async def scenario() -> None:
        state = SharedRedisState()
        writer = RuntimeVaultStore(FakeRedis(state), key_prefix="lag", master_key=RAW_MASTER_KEY)
        await writer.write_secret(
            path=PATH,
            value="postgres://user:pass@db/v1",
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_failure_v2",
            activate=True,
        )
        manifest = tmp_path / "runtime-vault.yaml"
        manifest.write_text("DATABASE_URL:\n  path: prod/wm-lag/DATABASE_URL\n", encoding="utf-8")
        monkeypatch.setattr("wm_runtime_vault.bootstrap.load_master_key", lambda **_kwargs: RAW_MASTER_KEY)
        with pytest.raises(RuntimeVaultRunnerError, match="runtime vault redis operation failed"):
            await prepare_runtime_vault_command(
                redis_url="redis://example/0",
                redis_key_prefix="lag",
                manifest_path=str(manifest),
                argv=["python3", "-c", "print('ok')"],
                master_key_fd=3,
                base_env=runner_env(),
                redis_client_factory=lambda _url: FakeRedis(state, fail_key_predicate=lambda mode, key: mode == 'read' and ':version:' in key),
            )

    asyncio.run(scenario())


def test_close_failure_does_not_mask_resolution_error(caplog, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    caplog.set_level(logging.WARNING, logger="wm_runtime_vault.audit")

    async def scenario() -> None:
        state = SharedRedisState()
        writer = RuntimeVaultStore(FakeRedis(state), key_prefix="lag", master_key=RAW_MASTER_KEY)
        await writer.write_secret(
            path=PATH,
            value="postgres://user:pass@db/v1",
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_close_failure_v1",
            activate=False,
        )
        manifest = tmp_path / "runtime-vault.yaml"
        manifest.write_text("DATABASE_URL:\n  path: prod/wm-lag/DATABASE_URL\n", encoding="utf-8")
        monkeypatch.setattr("wm_runtime_vault.bootstrap.load_master_key", lambda **_kwargs: RAW_MASTER_KEY)
        with pytest.raises(RuntimeVaultRunnerError, match="runtime vault secret not found"):
            await prepare_runtime_vault_command(
                redis_url="redis://example/0",
                redis_key_prefix="lag",
                manifest_path=str(manifest),
                argv=["python3", "-c", "print('ok')"],
                master_key_fd=3,
                base_env=runner_env(),
                redis_client_factory=lambda _url: ClosingRedis(state),
            )

    asyncio.run(scenario())
    assert "runtime_vault_runner_resolution_failure" in caplog.text
    assert "runtime_vault_runner_close_failure" in caplog.text



def load_prepare(manifest: Path):
    async def _prepare() -> None:
        await prepare_runtime_vault_command(
            redis_url="redis://example/0",
            redis_key_prefix="lag",
            manifest_path=str(manifest),
            argv=["python3", "-c", "print('ok')"],
            master_key_fd=3,
            base_env=runner_env(),
            redis_client_factory=lambda _url: FakeRedis(SharedRedisState()),
        )
    return _prepare()
