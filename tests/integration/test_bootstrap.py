from __future__ import annotations

import asyncio
import json
import logging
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
                    "WM_RUNTIME_VAULT_REDIS_URL": "redis://:vault-pw@vault-redis:6379/13",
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
        assert "WM_RUNTIME_VAULT_REDIS_URL" not in prepared.env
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
        # Still fails closed -- an unactivated binding must never boot the process.
        # The message now names the actual cause instead of claiming the secret
        # is missing; the runner's classification stays "not_found".
        with pytest.raises(RuntimeVaultRunnerError, match="has no active version"):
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


def test_prepare_runtime_vault_command_resolves_templated_path_with_env(
    tmp_path, fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def scenario() -> None:
        store = RuntimeVaultStore(fake_redis, key_prefix="lag", master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path="dev/wm-lag/DATABASE_URL",
            value="postgres://user:pass@db/dev",
            env="dev",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_20260627_dev",
            activate=True,
        )
        manifest_path = tmp_path / "runtime-vault.yaml"
        manifest_path.write_text(
            """
service: wm-lag
DATABASE_URL:
  vault_path_template: "{env}/{service}/DATABASE_URL"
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
            base_env=runner_env(),
            redis_client_factory=lambda _url: fake_redis,
            env="dev",
        )
        assert prepared.env["DATABASE_URL"] == "postgres://user:pass@db/dev"

    asyncio.run(scenario())


def test_prepare_runtime_vault_command_env_fallback_used_for_optional_missing(
    tmp_path, fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, caplog
) -> None:
    caplog.set_level(logging.INFO, logger="wm_runtime_vault.audit")

    async def scenario() -> None:
        # Vault is intentionally empty: the optional secret misses in vault and,
        # with --allow-env-fallback, resolves from the process environment.
        manifest_path = tmp_path / "runtime-vault.yaml"
        manifest_path.write_text(
            """
OPTIONAL_TOKEN:
  path: prod/wm-lag/OPTIONAL_TOKEN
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
            base_env=runner_env(extra={"OPTIONAL_TOKEN": "from-env"}),
            redis_client_factory=lambda _url: fake_redis,
            allow_env_fallback=True,
        )
        assert prepared.env["OPTIONAL_TOKEN"] == "from-env"
        assert prepared.resolved == []

    asyncio.run(scenario())
    events = [record.msg for record in caplog.records]
    assert "runtime_vault_env_fallback_used" in events
    fallback_record = next(
        record for record in caplog.records if record.msg == "runtime_vault_env_fallback_used"
    )
    assert fallback_record.runtime_vault_env_var == "OPTIONAL_TOKEN"
    assert "from-env" not in caplog.text


def test_prepare_runtime_vault_command_env_fallback_absent_leaves_optional_unset(
    tmp_path, fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def scenario() -> None:
        manifest_path = tmp_path / "runtime-vault.yaml"
        manifest_path.write_text(
            """
OPTIONAL_TOKEN:
  path: prod/wm-lag/OPTIONAL_TOKEN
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
            base_env=runner_env(),
            redis_client_factory=lambda _url: fake_redis,
            allow_env_fallback=True,
        )
        assert "OPTIONAL_TOKEN" not in prepared.env

    asyncio.run(scenario())


def test_prepare_runtime_vault_command_skips_optional_template_when_env_absent(
    tmp_path, fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def scenario() -> None:
        # An optional binding whose vault_path_template cannot resolve (no --env
        # supplied) must be skipped (env var unset), not crash the whole run.
        manifest_path = tmp_path / "runtime-vault.yaml"
        manifest_path.write_text(
            """
OPTIONAL_TOKEN:
  vault_path_template: "{env}/wm-lag/OPTIONAL_TOKEN"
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
            base_env=runner_env(),
            redis_client_factory=lambda _url: fake_redis,
        )
        assert "OPTIONAL_TOKEN" not in prepared.env

    asyncio.run(scenario())


def test_prepare_runtime_vault_command_env_fallback_never_satisfies_required(
    tmp_path, fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def scenario() -> None:
        # Required secret missing in the (empty) vault must fail closed even when
        # --allow-env-fallback is set and the env var is present: fallback must
        # never silently satisfy a required secret.
        manifest_path = tmp_path / "runtime-vault.yaml"
        manifest_path.write_text(
            """
DATABASE_URL:
  path: prod/wm-lag/DATABASE_URL
  required: true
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
                base_env=runner_env(extra={"DATABASE_URL": "from-env"}),
                redis_client_factory=lambda _url: fake_redis,
                allow_env_fallback=True,
            )

    asyncio.run(scenario())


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


def test_prepare_runtime_vault_command_removes_inherited_env_vars(
    tmp_path, fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Removal, fixed default, and vault injection coexist in one manifest.

    The removal assertions test for key *absence*, never for an empty value: a
    child that inherits PREFECT_API_KEY="" still holds the variable, and the
    contract this backs (wmah-infra ADR-0001 D5) is that the key is gone.
    """

    async def scenario() -> None:
        store = RuntimeVaultStore(fake_redis, key_prefix="lag", master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path=RUNTIME_SECRET_PATH,
            value="postgres://user:pass@db/v1",
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_20260823_v1",
            activate=True,
        )
        manifest_path = tmp_path / "runtime-vault.yaml"
        manifest_path.write_text(
            """
DATABASE_URL:
  path: prod/wm-lag/DATABASE_URL
LOG_LEVEL:
  secret: false
  default: info
PREFECT_API_KEY:
  remove: true
  description: control-plane credential must not reach the job child
PREFECT_API_AUTH_STRING:
  remove: true
NEVER_SET_IN_PARENT:
  remove: true
OPTIONAL_MISSING_SECRET:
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
            argv=[
                sys.executable,
                "-c",
                "import json, os; print(json.dumps(sorted(os.environ)))",
            ],
            master_key_fd=3,
            base_env=runner_env(
                extra={
                    "BASELINE": "kept",
                    "PREFECT_API_KEY": "pnu_control_plane_token",
                    "PREFECT_API_AUTH_STRING": "admin:control-plane-password",
                    "OPTIONAL_MISSING_SECRET": "stale-inherited-value",
                    master_key_module.INHERITED_FDS_ENV: "3",
                }
            ),
            redis_client_factory=lambda _url: fake_redis,
        )
        # Removed: the key is absent, not blank.
        assert "PREFECT_API_KEY" not in prepared.env
        assert "PREFECT_API_AUTH_STRING" not in prepared.env
        # Idempotent: a removal target the parent never set is not an error.
        assert "NEVER_SET_IN_PARENT" not in prepared.env
        # An optional secret that does not resolve also takes the inherited value away.
        assert "OPTIONAL_MISSING_SECRET" not in prepared.env
        # Coexistence: injection and fixed default are untouched by the removals.
        assert prepared.env["DATABASE_URL"] == "postgres://user:pass@db/v1"
        assert prepared.env["LOG_LEVEL"] == "info"
        assert prepared.env["BASELINE"] == "kept"
        # The removed values must not survive under any other key. Asserting on
        # repr(prepared) would prove nothing here: RuntimeVaultPreparedCommand
        # declares env and resolved with field(repr=False), so those strings could
        # never appear in it whatever the removal did.
        assert "pnu_control_plane_token" not in prepared.env.values()
        assert "admin:control-plane-password" not in prepared.env.values()

        # The real child process is the contract's subject: assert on the env it
        # actually receives after execve, not only on the prepared mapping.
        exit_code, stdout = _run_prepared_command_probe(prepared)
        assert exit_code == 0
        child_env_keys = set(json.loads(stdout))
        assert "PREFECT_API_KEY" not in child_env_keys
        assert "PREFECT_API_AUTH_STRING" not in child_env_keys
        assert "NEVER_SET_IN_PARENT" not in child_env_keys
        assert "DATABASE_URL" in child_env_keys
        assert "LOG_LEVEL" in child_env_keys

    with caplog.at_level(logging.INFO, logger="wm_runtime_vault.audit"):
        asyncio.run(scenario())

    inject_record = next(
        record for record in caplog.records if record.msg == "runtime_vault_runner_inject_success"
    )
    # Injection and removal must be distinguishable in the audit trail, and the
    # removal list must report the EFFECT, not the manifest's intent: a variable the
    # runner never held was not taken away from anyone. Recording it anyway would make
    # a misspelled removal target read as a credential successfully withheld.
    # OPTIONAL_MISSING_SECRET is here because the audit field means "what disappeared
    # from the child", not "what a remove: true binding named". A field that listed only
    # the latter would report a child env cleaner than the one actually handed over.
    assert inject_record.runtime_vault_removed_env_vars == (
        "PREFECT_API_KEY",
        "PREFECT_API_AUTH_STRING",
        "OPTIONAL_MISSING_SECRET",
    )
    assert "NEVER_SET_IN_PARENT" not in inject_record.runtime_vault_removed_env_vars
    assert inject_record.runtime_vault_env_vars == ("DATABASE_URL", "LOG_LEVEL")
    assert inject_record.runtime_vault_secret_count == 1
    assert "stale-inherited-value" not in caplog.text
    assert "pnu_control_plane_token" not in caplog.text
    assert "admin:control-plane-password" not in caplog.text
