from __future__ import annotations

import asyncio
import json
import os
import sys
from pathlib import Path

import pytest

from wm_runtime_vault import master_key as master_key_module
from wm_runtime_vault.bootstrap import RuntimeVaultRunnerError, exec_prepared_runtime_vault_command, prepare_runtime_vault_command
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


def _run_prepared_command_probe(prepared) -> tuple[int, str]:
    read_fd, write_fd = os.pipe()
    pid = os.fork()
    if pid == 0:
        try:
            os.close(read_fd)
            os.dup2(write_fd, 1)
            os.close(write_fd)
            exec_prepared_runtime_vault_command(prepared)
        except BaseException:
            os._exit(1)
    os.close(write_fd)
    chunks: list[bytes] = []
    try:
        while True:
            chunk = os.read(read_fd, 4096)
            if not chunk:
                break
            chunks.append(chunk)
    finally:
        os.close(read_fd)
    _, status = os.waitpid(pid, 0)
    return os.waitstatus_to_exitcode(status), b"".join(chunks).decode().strip()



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
            base_env={
                "BASELINE": "kept",
                "OPTIONAL_MISSING": "old",
                master_key_module.INHERITED_FDS_ENV: "3",
            },
            redis_client_factory=lambda _url: fake_redis,
        )
        assert prepared.argv == ["python3", "-c", "print('ok')"]
        assert prepared.env["BASELINE"] == "kept"
        assert prepared.env["DATABASE_URL"] == "postgres://user:pass@db/v1"
        assert prepared.env["PINNED_DATABASE_URL"] == "postgres://user:pass@db/v2"
        assert prepared.env["FLAG"] == "enabled"
        assert "OPTIONAL_MISSING" not in prepared.env
        assert master_key_module.INHERITED_FDS_ENV not in prepared.env
        prepared_repr = repr(prepared)
        assert "env=" not in prepared_repr
        assert "resolved=" not in prepared_repr
        assert "postgres://user:pass@db/v1" not in prepared_repr
        assert "postgres://user:pass@db/v2" not in prepared_repr
        assert "enabled" not in prepared_repr

    asyncio.run(scenario())


def test_prepare_runtime_vault_command_keeps_master_key_fd_out_of_exec_child(
    tmp_path: Path,
    fake_redis: FakeRedis,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario() -> tuple[int, str]:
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
        manifest_path = tmp_path / "runtime-vault.yaml"
        manifest_path.write_text(
            """
DATABASE_URL:
  path: prod/wm-lag/DATABASE_URL
""".strip(),
            encoding="utf-8",
        )
        credential_dir = tmp_path / "run" / "credentials"
        credential_dir.mkdir(parents=True)
        key_path = credential_dir / "runtime-vault-master.bin"
        key_path.write_bytes(RAW_MASTER_KEY)
        monkeypatch.setattr(
            master_key_module,
            "ALLOWED_PLATFORM_MASTER_KEY_DIRS",
            (f"{credential_dir.as_posix()}/",),
        )
        fd_handle = os.open(key_path, os.O_RDONLY)
        os.set_inheritable(fd_handle, True)
        monkeypatch.setenv(master_key_module.INHERITED_FDS_ENV, str(fd_handle))
        probe_script = """
import json
import os
import sys

fd = int(sys.argv[1])
result = {"env": os.environ.get("WM_RUNTIME_VAULT_INHERITED_FDS")}
try:
    os.lseek(fd, 0, os.SEEK_SET)
    result["fd_bytes"] = os.read(fd, 32).decode()
except OSError as exc:
    result["fd_error"] = exc.errno
print(json.dumps(result))
""".strip()
        try:
            prepared = await prepare_runtime_vault_command(
                redis_url="redis://example/0",
                redis_key_prefix="lag",
                manifest_path=str(manifest_path),
                argv=[sys.executable, "-c", probe_script, str(fd_handle)],
                master_key_fd=fd_handle,
                redis_client_factory=lambda _url: fake_redis,
            )
            assert master_key_module.INHERITED_FDS_ENV not in prepared.env
            assert os.get_inheritable(fd_handle) is False
            return _run_prepared_command_probe(prepared)
        finally:
            os.close(fd_handle)

    exit_code, output = asyncio.run(scenario())
    assert exit_code == 0
    assert json.loads(output) == {"env": None, "fd_error": 9}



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
