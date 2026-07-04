from __future__ import annotations

import asyncio
import json
import os
import sys
from pathlib import Path

import pytest

from tests.integration._fake_redis import FakeRedis, runner_env
from wm_runtime_vault import master_key as master_key_module
from wm_runtime_vault.bootstrap import RuntimeVaultRunnerError, exec_prepared_runtime_vault_command, prepare_runtime_vault_command
from wm_runtime_vault.store import RuntimeVaultStore

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
RUNTIME_SECRET_PATH = "prod/wm-lag/DATABASE_URL"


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
            base_env=runner_env(
                extra={
                    "BASELINE": "kept",
                    "OPTIONAL_MISSING": "old",
                    master_key_module.INHERITED_FDS_ENV: "3",
                }
            ),
            redis_client_factory=lambda _url: fake_redis,
        )
        assert prepared.argv == ["python3", "-c", "print('ok')"]
        assert prepared.env["BASELINE"] == "kept"
        assert prepared.env["DATABASE_URL"] == "postgres://user:pass@db/v1"
        assert prepared.env["PINNED_DATABASE_URL"] == "postgres://user:pass@db/v2"
        assert prepared.env["FLAG"] == "enabled"
        assert "OPTIONAL_MISSING" not in prepared.env
        assert master_key_module.INHERITED_FDS_ENV not in prepared.env
        assert "WM_RUNTIME_VAULT_RUNNER_PROVENANCE" not in prepared.env
        assert "WM_RUNTIME_VAULT_GATEWAY_BOOTSTRAP_REDIS_PRINCIPAL" not in prepared.env
        assert "WM_RUNTIME_VAULT_BATCH_BOOTSTRAP_REDIS_PRINCIPAL" not in prepared.env
        assert ("acl_whoami", fake_redis.username) in fake_redis.command_log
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
result = {
    "env": os.environ.get("WM_RUNTIME_VAULT_INHERITED_FDS"),
    "provenance": os.environ.get("WM_RUNTIME_VAULT_RUNNER_PROVENANCE"),
    "gateway_principal": os.environ.get("WM_RUNTIME_VAULT_GATEWAY_BOOTSTRAP_REDIS_PRINCIPAL"),
    "batch_principal": os.environ.get("WM_RUNTIME_VAULT_BATCH_BOOTSTRAP_REDIS_PRINCIPAL"),
}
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
                base_env=runner_env(
                    extra={
                        master_key_module.INHERITED_FDS_ENV: str(fd_handle),
                    }
                ),
                redis_client_factory=lambda _url: fake_redis,
            )
            assert master_key_module.INHERITED_FDS_ENV not in prepared.env
            assert os.get_inheritable(fd_handle) is False
            return _run_prepared_command_probe(prepared)
        finally:
            os.close(fd_handle)

    exit_code, output = asyncio.run(scenario())
    assert exit_code == 0
    assert json.loads(output) == {
        "env": None,
        "provenance": None,
        "gateway_principal": None,
        "batch_principal": None,
        "fd_error": 9,
    }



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
                base_env=runner_env(),
                redis_client_factory=lambda _url: fake_redis,
            )

    asyncio.run(scenario())


def test_prepare_runtime_vault_command_requires_runner_provenance(tmp_path, fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text("DATABASE_URL:\n  path: prod/wm-lag/DATABASE_URL\n", encoding="utf-8")
    monkeypatch.setattr("wm_runtime_vault.bootstrap.load_master_key", lambda **_kwargs: RAW_MASTER_KEY)

    async def scenario() -> None:
        with pytest.raises(RuntimeVaultRunnerError, match="WM_RUNTIME_VAULT_RUNNER_PROVENANCE is required"):
            await prepare_runtime_vault_command(
                redis_url="redis://example/0",
                redis_key_prefix="lag",
                manifest_path=str(manifest_path),
                argv=["python3", "-c", "print('ok')"],
                master_key_fd=3,
                base_env={},
                redis_client_factory=lambda _url: fake_redis,
            )

    asyncio.run(scenario())


def test_prepare_runtime_vault_command_rejects_unknown_runner_provenance(tmp_path, fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text("DATABASE_URL:\n  path: prod/wm-lag/DATABASE_URL\n", encoding="utf-8")
    monkeypatch.setattr("wm_runtime_vault.bootstrap.load_master_key", lambda **_kwargs: RAW_MASTER_KEY)

    async def scenario() -> None:
        with pytest.raises(RuntimeVaultRunnerError, match="must be one of: gateway_bootstrap, batch_bootstrap"):
            await prepare_runtime_vault_command(
                redis_url="redis://example/0",
                redis_key_prefix="lag",
                manifest_path=str(manifest_path),
                argv=["python3", "-c", "print('ok')"],
                master_key_fd=3,
                base_env=runner_env(provenance="unknown_bootstrap"),
                redis_client_factory=lambda _url: fake_redis,
            )

    asyncio.run(scenario())


def test_prepare_runtime_vault_command_verifies_runner_principal_before_manifest_load(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake_redis = FakeRedis(username="rv_gateway")
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text("THIS SHOULD NOT BE READ", encoding="utf-8")

    manifest_loaded = False
    master_key_loaded = False

    def fail_manifest(_path: str):
        nonlocal manifest_loaded
        manifest_loaded = True
        raise AssertionError("manifest must not load before principal verification")

    def fail_master_key(**_kwargs):
        nonlocal master_key_loaded
        master_key_loaded = True
        raise AssertionError("master key must not load before principal verification")

    monkeypatch.setattr("wm_runtime_vault.bootstrap.load_runtime_vault_manifest", fail_manifest)
    monkeypatch.setattr("wm_runtime_vault.bootstrap.load_master_key", fail_master_key)

    async def scenario() -> None:
        with pytest.raises(RuntimeVaultRunnerError, match="principal mismatch"):
            await prepare_runtime_vault_command(
                redis_url="redis://example/0",
                redis_key_prefix="lag",
                manifest_path=str(manifest_path),
                argv=["python3", "-c", "print('ok')"],
                master_key_fd=3,
                base_env=runner_env(provenance="batch_bootstrap"),
                redis_client_factory=lambda _url: fake_redis,
            )

    asyncio.run(scenario())
    assert manifest_loaded is False
    assert master_key_loaded is False


def test_prepare_runtime_vault_command_resolves_non_secret_default_without_vault_lookup(tmp_path, fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch) -> None:
    async def scenario() -> None:
        # Vault is intentionally empty: a required non-secret binding must
        # resolve from its manifest default with no vault lookup at all.
        manifest_path = tmp_path / "runtime-vault.yaml"
        manifest_path.write_text(
            """
LOG_LEVEL:
  secret: false
  default: info
  description: plain config injected without vault lookup
  owner: wm-infra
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
            base_env=runner_env(extra={master_key_module.INHERITED_FDS_ENV: "3"}),
            redis_client_factory=lambda _url: fake_redis,
        )
        assert prepared.env["LOG_LEVEL"] == "info"
        assert prepared.resolved == []

    asyncio.run(scenario())
