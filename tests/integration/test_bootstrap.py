from __future__ import annotations

import asyncio

import pytest

from wm_runtime_vault.bootstrap import RuntimeVaultRunnerError, prepare_runtime_vault_command
from wm_runtime_vault.store import RuntimeVaultStore

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
RUNTIME_SECRET_PATH = "prod/wm-lag/DATABASE_URL"


class FakeRedis:
    def __init__(self) -> None:
        self.hashes: dict[str, dict[str, str]] = {}
        self.sets: dict[str, set[str]] = {}

    async def exists(self, key: str) -> int:
        return int(key in self.hashes)

    async def hset(self, key: str, mapping: dict[str, str]) -> int:
        bucket = self.hashes.setdefault(key, {})
        bucket.update(mapping)
        return len(mapping)

    async def hgetall(self, key: str) -> dict[str, str]:
        return dict(self.hashes.get(key, {}))

    async def sadd(self, key: str, *values: str) -> int:
        bucket = self.sets.setdefault(key, set())
        bucket.update(values)
        return len(values)

    async def smembers(self, key: str) -> set[str]:
        return set(self.sets.get(key, set()))

    async def hsetnx(self, key: str, field: str, value: str) -> int:
        bucket = self.hashes.setdefault(key, {})
        if field in bucket:
            return 0
        bucket[field] = value
        return 1

    async def aclose(self) -> None:
        return None


@pytest.fixture
def fake_redis() -> FakeRedis:
    return FakeRedis()



def test_prepare_runtime_vault_command_uses_active_only_and_unsets_optional_missing(tmp_path, fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch) -> None:
    async def scenario() -> None:
        store = RuntimeVaultStore(fake_redis, key_prefix="lag", master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path=RUNTIME_SECRET_PATH,
            value="postgres://user:pass@db/v1",
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_20260627_v1",
            activate=True,
        )
        await store.write_secret(
            path=RUNTIME_SECRET_PATH,
            value="postgres://user:pass@db/v2",
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_20260627_v2",
            activate=False,
        )
        await store.write_secret(
            path="prod/wm-lag/OPTIONAL_FLAG",
            value="enabled",
            env="prod",
            service="wm-lag",
            secret_name="OPTIONAL_FLAG",
            version="rv_20260627_flag",
            activate=True,
        )
        manifest_path = tmp_path / "runtime-vault.yaml"
        manifest_path.write_text(
            """
DATABASE_URL:
  path: prod/wm-lag/DATABASE_URL
PINNED_DATABASE_URL:
  path: prod/wm-lag/DATABASE_URL
  version: rv_20260627_v2
FLAG:
  path: prod/wm-lag/OPTIONAL_FLAG
OPTIONAL_MISSING:
  path: prod/wm-lag/DOES_NOT_EXIST
  optional: true
""".strip(),
            encoding="utf-8",
        )
        monkeypatch.setattr(
            "wm_runtime_vault.bootstrap.load_master_key",
            lambda **_kwargs: RAW_MASTER_KEY,
        )
        prepared = await prepare_runtime_vault_command(
            redis_url="redis://example/0",
            redis_key_prefix="lag",
            manifest_path=str(manifest_path),
            argv=["python3", "-c", "print('ok')"],
            master_key_fd=3,
            base_env={"BASELINE": "kept", "OPTIONAL_MISSING": "old"},
            redis_client_factory=lambda _url: fake_redis,
        )
        assert prepared.argv == ["python3", "-c", "print('ok')"]
        assert prepared.env["BASELINE"] == "kept"
        assert prepared.env["DATABASE_URL"] == "postgres://user:pass@db/v1"
        assert prepared.env["PINNED_DATABASE_URL"] == "postgres://user:pass@db/v2"
        assert prepared.env["FLAG"] == "enabled"
        assert "OPTIONAL_MISSING" not in prepared.env
        prepared_repr = repr(prepared)
        assert "env=" not in prepared_repr
        assert "resolved=" not in prepared_repr
        assert "postgres://user:pass@db/v1" not in prepared_repr
        assert "postgres://user:pass@db/v2" not in prepared_repr
        assert "enabled" not in prepared_repr

    asyncio.run(scenario())



def test_prepare_runtime_vault_command_fails_closed_without_active_version(tmp_path, fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch) -> None:
    async def scenario() -> None:
        store = RuntimeVaultStore(fake_redis, key_prefix="lag", master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path=RUNTIME_SECRET_PATH,
            value="postgres://user:pass@db/v1",
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_20260627_v1",
            activate=False,
        )
        manifest_path = tmp_path / "runtime-vault.yaml"
        manifest_path.write_text(
            """
DATABASE_URL:
  path: prod/wm-lag/DATABASE_URL
""".strip(),
            encoding="utf-8",
        )
        monkeypatch.setattr(
            "wm_runtime_vault.bootstrap.load_master_key",
            lambda **_kwargs: RAW_MASTER_KEY,
        )
        with pytest.raises(RuntimeVaultRunnerError, match="runtime vault secret not found"):
            await prepare_runtime_vault_command(
                redis_url="redis://example/0",
                redis_key_prefix="lag",
                manifest_path=str(manifest_path),
                argv=["python3", "-c", "print('ok')"],
                master_key_fd=3,
                redis_client_factory=lambda _url: fake_redis,
            )

    asyncio.run(scenario())
