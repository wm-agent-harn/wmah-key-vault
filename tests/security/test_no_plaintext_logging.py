from __future__ import annotations

import asyncio
import logging
from pathlib import Path

import pytest

from wm_runtime_vault.bootstrap import RuntimeVaultRunnerError, prepare_runtime_vault_command
from wm_runtime_vault.models import RuntimeVaultCryptoError
from wm_runtime_vault.store import RuntimeVaultStore
from tests.integration._fake_redis import FakeRedis, SharedRedisState

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
OTHER_MASTER_KEY = b"abcdef0123456789abcdef0123456789"
PATH = "prod/wm-lag/DATABASE_URL"
SECRET_VALUE = "postgres://user:pass@db/secret"



def test_decrypt_failure_logging_does_not_leak_plaintext(caplog) -> None:
    caplog.set_level(logging.WARNING, logger="wm_runtime_vault.audit")

    async def scenario() -> None:
        state = SharedRedisState()
        writer_store = RuntimeVaultStore(FakeRedis(state), key_prefix="lag", master_key=RAW_MASTER_KEY)
        await writer_store.write_secret(
            path=PATH,
            value=SECRET_VALUE,
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_log_v1",
            activate=True,
        )
        reader_store = RuntimeVaultStore(FakeRedis(state), key_prefix="lag", master_key=OTHER_MASTER_KEY)
        with pytest.raises(RuntimeVaultCryptoError, match="runtime vault decryption failed"):
            await reader_store.read_version(PATH, "rv_log_v1")

    asyncio.run(scenario())
    assert "runtime_vault_decrypt_failure" in caplog.text
    assert SECRET_VALUE not in caplog.text



def test_runner_resolution_logging_does_not_leak_plaintext(caplog, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    caplog.set_level(logging.WARNING, logger="wm_runtime_vault.audit")

    async def scenario() -> None:
        state = SharedRedisState()
        store = RuntimeVaultStore(FakeRedis(state), key_prefix="lag", master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path=PATH,
            value=SECRET_VALUE,
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_log_v2",
            activate=True,
        )
        manifest = tmp_path / "runtime-vault.yaml"
        manifest.write_text("DATABASE_URL:\n  path: prod/wm-lag/DATABASE_URL\n", encoding="utf-8")
        monkeypatch.setattr("wm_runtime_vault.bootstrap.load_master_key", lambda **_kwargs: OTHER_MASTER_KEY)
        with pytest.raises(RuntimeVaultRunnerError, match="runtime vault decryption failed"):
            await prepare_runtime_vault_command(
                redis_url="redis://example/0",
                redis_key_prefix="lag",
                manifest_path=str(manifest),
                argv=["python3", "-c", "print('ok')"],
                master_key_fd=3,
                redis_client_factory=lambda _url: FakeRedis(state),
            )

    asyncio.run(scenario())
    assert "runtime_vault_decrypt_failure" in caplog.text
    assert "runtime_vault_runner_resolution_failure" in caplog.text
    assert SECRET_VALUE not in caplog.text
