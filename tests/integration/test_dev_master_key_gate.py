from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from tests.integration._fake_redis import FakeRedis, runner_env
from wm_runtime_vault.bootstrap import RuntimeVaultRunnerError, prepare_runtime_vault_command

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"


def test_runner_cannot_load_dev_master_key_even_with_valid_provenance(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    dev_dir = tmp_path / ".wmah-key-vault"
    dev_dir.mkdir()
    dev_key = dev_dir / "master.key"
    dev_key.write_bytes(RAW_MASTER_KEY)

    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        "DATABASE_URL:\n  path: prod/wm-lag/DATABASE_URL\n".strip(), encoding="utf-8"
    )

    fake_redis = FakeRedis()

    async def scenario() -> None:
        # Valid gateway provenance + matching principal; the only invalid thing is
        # the dev-path master key. The runner never passes allow_dev_key=True, so it
        # must fail closed regardless of provenance/principal state.
        with pytest.raises(RuntimeVaultRunnerError, match="platform-managed credential paths"):
            await prepare_runtime_vault_command(
                redis_url="redis://example/0",
                redis_key_prefix="lag",
                manifest_path=str(manifest_path),
                argv=["python3", "-c", "print('ok')"],
                master_key_file=str(dev_key),
                base_env=runner_env(),
                redis_client_factory=lambda _url: fake_redis,
            )

    asyncio.run(scenario())


def test_runner_loads_dev_master_key_when_allow_dev_key_opt_in(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    dev_dir = tmp_path / ".wmah-key-vault"
    dev_dir.mkdir()
    dev_key = dev_dir / "master.key"
    dev_key.write_bytes(RAW_MASTER_KEY)

    # No secret bindings: a non-secret default is enough to prove the runner got
    # past the master-key gate and produced a prepared command.
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        "LOG_LEVEL:\n  secret: false\n  default: info", encoding="utf-8"
    )

    fake_redis = FakeRedis()

    async def scenario() -> None:
        # allow_dev_key=True is the explicit opt-in the CLIs pass for --dev-key /
        # --allow-dev-key; the dev-path master key is now accepted.
        prepared = await prepare_runtime_vault_command(
            redis_url="redis://example/0",
            redis_key_prefix="lag",
            manifest_path=str(manifest_path),
            argv=["python3", "-c", "print('ok')"],
            master_key_file=str(dev_key),
            allow_dev_key=True,
            base_env=runner_env(),
            redis_client_factory=lambda _url: fake_redis,
        )
        assert prepared.env["LOG_LEVEL"] == "info"

    asyncio.run(scenario())
