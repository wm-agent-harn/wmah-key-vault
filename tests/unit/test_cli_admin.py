from __future__ import annotations

import io
import json
import sys

import pytest

from tests.integration._fake_redis import FakeRedis
from wm_runtime_vault import cli_admin
from wm_runtime_vault.manifest import RuntimeVaultManifest, RuntimeVaultManifestBinding


RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
SECRET_PATH = "prod/wm-lag/DATABASE_URL"
SECOND_SECRET_PATH = "prod/wm-lag/API_TOKEN"
OTHER_SECRET_PATH = "prod/wm-batch/BATCH_TOKEN"


@pytest.fixture
def fake_redis(monkeypatch: pytest.MonkeyPatch) -> FakeRedis:
    redis_client = FakeRedis()
    monkeypatch.setattr(cli_admin.redis, "from_url", lambda *_args, **_kwargs: redis_client)
    monkeypatch.setattr(cli_admin, "load_master_key", lambda **_kwargs: RAW_MASTER_KEY)
    return redis_client



def test_write_from_env_outputs_redacted_metadata(fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    monkeypatch.setenv("WM_SECRET_VALUE", "postgres://user:pass@db/v1")

    exit_code = cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "write",
            SECRET_PATH,
            "--value-env",
            "WM_SECRET_VALUE",
            "--activate",
            "--version",
            "rv_20260627_v1",
        ]
    )

    assert exit_code == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["path"] == SECRET_PATH
    assert payload["secret_version"]["version"] == "rv_20260627_v1"
    assert payload["secret_version"]["is_active"] is True
    assert "postgres://user:pass@db/v1" not in json.dumps(payload)



def test_write_from_stdin_and_inspect_stays_redacted(fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    monkeypatch.setattr(sys, "stdin", io.StringIO("postgres://user:pass@db/v2"))

    cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "write",
            SECRET_PATH,
            "--value-stdin",
            "--version",
            "rv_20260627_v2",
        ]
    )
    capsys.readouterr()

    cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "inspect",
            SECRET_PATH,
        ]
    )
    payload = json.loads(capsys.readouterr().out)
    assert payload["path"] == SECRET_PATH
    assert payload["versions"][0]["version"] == "rv_20260627_v2"
    assert payload["activation"] is None
    assert "value" not in json.dumps(payload)



def test_activate_requires_existing_version(fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    monkeypatch.setenv("WM_SECRET_VALUE", "postgres://user:pass@db/v3")
    cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "write",
            SECRET_PATH,
            "--value-env",
            "WM_SECRET_VALUE",
            "--version",
            "rv_20260627_v3",
        ]
    )
    capsys.readouterr()

    cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "activate",
            SECRET_PATH,
            "--version",
            "rv_20260627_v3",
        ]
    )
    payload = json.loads(capsys.readouterr().out)
    assert payload["activation"]["version"] == "rv_20260627_v3"


def test_get_reads_active_and_named_version(fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    monkeypatch.setenv("WM_SECRET_VALUE_V1", "postgres://user:pass@db/v1")
    cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "write",
            SECRET_PATH,
            "--value-env",
            "WM_SECRET_VALUE_V1",
            "--activate",
            "--version",
            "rv_20260627_v1",
        ]
    )
    capsys.readouterr()

    monkeypatch.setenv("WM_SECRET_VALUE_V2", "postgres://user:pass@db/v2")
    cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "write",
            SECRET_PATH,
            "--value-env",
            "WM_SECRET_VALUE_V2",
            "--version",
            "rv_20260627_v2",
        ]
    )
    capsys.readouterr()

    cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "get",
            SECRET_PATH,
        ]
    )
    latest_payload = json.loads(capsys.readouterr().out)
    assert latest_payload["path"] == SECRET_PATH
    assert latest_payload["version"] == "rv_20260627_v1"
    assert latest_payload["value"] == "postgres://user:pass@db/v1"
    assert latest_payload["is_active"] is True

    cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "get",
            SECRET_PATH,
            "--version",
            "rv_20260627_v2",
        ]
    )
    named_payload = json.loads(capsys.readouterr().out)
    assert named_payload["path"] == SECRET_PATH
    assert named_payload["version"] == "rv_20260627_v2"
    assert named_payload["value"] == "postgres://user:pass@db/v2"
    assert named_payload["is_active"] is False


def test_list_returns_matching_paths(fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    monkeypatch.setenv("WM_SECRET_VALUE", "postgres://user:pass@db/v1")
    monkeypatch.setenv("WM_API_TOKEN", "api-token-v1")
    monkeypatch.setenv("WM_BATCH_TOKEN", "batch-token-v1")
    for path, env_name, version in [
        (SECRET_PATH, "WM_SECRET_VALUE", "rv_20260627_v1"),
        (SECOND_SECRET_PATH, "WM_API_TOKEN", "rv_20260627_api_v1"),
        (OTHER_SECRET_PATH, "WM_BATCH_TOKEN", "rv_20260627_batch_v1"),
    ]:
        cli_admin.main(
            [
                "--redis-url",
                "redis://example/0",
                "--redis-key-prefix",
                "lag",
                "--master-key-fd",
                "3",
                "write",
                path,
                "--value-env",
                env_name,
                "--version",
                version,
            ]
        )
        capsys.readouterr()

    cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "list",
            "prod/wm-lag",
        ]
    )
    payload = json.loads(capsys.readouterr().out)
    assert payload == {
        "prefix": "prod/wm-lag",
        "paths": [SECOND_SECRET_PATH, SECRET_PATH],
    }


def test_delete_removes_all_versions_for_path(fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    monkeypatch.setenv("WM_SECRET_VALUE_V1", "postgres://user:pass@db/v1")
    monkeypatch.setenv("WM_SECRET_VALUE_V2", "postgres://user:pass@db/v2")
    for env_name, activate, version in [
        ("WM_SECRET_VALUE_V1", True, "rv delete v1"),
        ("WM_SECRET_VALUE_V2", False, "rv_delete_v2"),
    ]:
        argv = [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "write",
            SECRET_PATH,
            "--value-env",
            env_name,
            "--version",
            version,
        ]
        if activate:
            argv.append("--activate")
        cli_admin.main(argv)
        capsys.readouterr()

    cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "delete",
            SECRET_PATH,
        ]
    )
    payload = json.loads(capsys.readouterr().out)
    assert payload["path"] == SECRET_PATH
    assert payload["deleted_versions"] == ["rv delete v1", "rv_delete_v2"]
    assert payload["active_version"] == "rv delete v1"

    with pytest.raises(SystemExit) as excinfo:
        cli_admin.main(
            [
                "--redis-url",
                "redis://example/0",
                "--redis-key-prefix",
                "lag",
                "--master-key-fd",
                "3",
                "get",
                SECRET_PATH,
            ]
        )
    assert "runtime vault secret not found" in str(excinfo.value)


def test_activate_rejects_unknown_version(fake_redis: FakeRedis) -> None:
    with pytest.raises(SystemExit) as excinfo:
        cli_admin.main(
            [
                "--redis-url",
                "redis://example/0",
                "--redis-key-prefix",
                "lag",
                "--master-key-fd",
                "3",
                "activate",
                SECRET_PATH,
                "--version",
                "rv_missing",
            ]
        )
    assert "runtime vault secret not found" in str(excinfo.value)



def test_write_rejects_missing_env_value(fake_redis: FakeRedis) -> None:
    with pytest.raises(SystemExit) as excinfo:
        cli_admin.main(
            [
                "--redis-url",
                "redis://example/0",
                "--redis-key-prefix",
                "lag",
                "--master-key-fd",
                "3",
                "write",
                SECRET_PATH,
                "--value-env",
                "WM_SECRET_VALUE_MISSING",
            ]
        )
    assert "WM_SECRET_VALUE_MISSING" in str(excinfo.value)



def test_parser_rejects_raw_value_literal_flag(fake_redis: FakeRedis) -> None:
    with pytest.raises(SystemExit) as excinfo:
        cli_admin.main(
            [
                "--redis-url",
                "redis://example/0",
                "--redis-key-prefix",
                "lag",
                "--master-key-fd",
                "3",
                "write",
                SECRET_PATH,
                "--value",
                "literal-secret",
            ]
        )
    assert excinfo.value.code == 2


def test_env_validate_needs_no_redis_or_master_key(tmp_path, capsys) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
DATABASE_URL: prod/wm-lag/DATABASE_URL
LOG_LEVEL:
  secret: false
  default: info
PREFECT_API_KEY:
  remove: true
""".strip(),
        encoding="utf-8",
    )

    exit_code = cli_admin.main(["env", "validate", str(manifest_path)])

    assert exit_code == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is True
    assert payload["bindings"] == [
        {
            "env_var": "DATABASE_URL",
            "path": SECRET_PATH,
            "secret": True,
            "required": True,
            "version": None,
            "remove": False,
        },
        {
            "env_var": "LOG_LEVEL",
            "path": None,
            "secret": False,
            "required": True,
            "version": None,
            "remove": False,
        },
        # A removal is visible in the static listing: secret=False alone would
        # make it indistinguishable from the fixed-default binding above.
        {
            "env_var": "PREFECT_API_KEY",
            "path": None,
            "secret": False,
            "required": False,
            "version": None,
            "remove": True,
        },
    ]


def test_env_validate_rejects_invalid_manifest(tmp_path) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
LOG_LEVEL:
  secret: false
""".strip(),
        encoding="utf-8",
    )

    with pytest.raises(SystemExit) as excinfo:
        cli_admin.main(["env", "validate", str(manifest_path)])
    assert "requires a default when secret is false" in str(excinfo.value)


def test_env_check_requires_redis_arguments(tmp_path) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text("DATABASE_URL: prod/wm-lag/DATABASE_URL", encoding="utf-8")

    with pytest.raises(SystemExit) as excinfo:
        cli_admin.main(["env", "check", str(manifest_path)])
    assert "--redis-url and --redis-key-prefix are required" in str(excinfo.value)


def test_env_check_reports_two_tier_failures_then_passes(fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, tmp_path, capsys) -> None:
    monkeypatch.setenv("WM_SECRET_VALUE", "postgres://user:pass@db/v1")
    monkeypatch.setenv("WM_API_TOKEN", "api-token-v1")
    base_argv = [
        "--redis-url",
        "redis://example/0",
        "--redis-key-prefix",
        "lag",
        "--master-key-fd",
        "3",
    ]
    cli_admin.main(
        base_argv
        + ["write", SECRET_PATH, "--value-env", "WM_SECRET_VALUE", "--activate", "--version", "rv_20260704_v1"]
    )
    capsys.readouterr()
    cli_admin.main(
        base_argv + ["write", SECOND_SECRET_PATH, "--value-env", "WM_API_TOKEN", "--version", "rv_20260704_api"]
    )
    capsys.readouterr()

    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        f"""
DATABASE_URL: {SECRET_PATH}
API_TOKEN: {SECOND_SECRET_PATH}
MISSING_SECRET: prod/wm-lag/DOES_NOT_EXIST
PINNED_MISSING:
  path: {SECRET_PATH}
  version: rv_never_written
OPTIONAL_MISSING:
  path: prod/wm-lag/OPTIONAL_ABSENT
  optional: true
LOG_LEVEL:
  secret: false
  default: info
""".strip(),
        encoding="utf-8",
    )

    exit_code = cli_admin.main(base_argv + ["env", "check", str(manifest_path)])
    assert exit_code == 1
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is False
    assert "checked" not in payload
    assert payload["checked_secret"] == 4
    assert payload["checked_non_secret"] == 1
    assert payload["skipped_optional"] == 1
    assert payload["failures"] == [
        {"env_var": "API_TOKEN", "path": SECOND_SECRET_PATH, "reason": "no_active_version"},
        {"env_var": "MISSING_SECRET", "path": "prod/wm-lag/DOES_NOT_EXIST", "reason": "path_not_found"},
        {"env_var": "PINNED_MISSING", "path": SECRET_PATH, "reason": "version_not_found"},
    ]

    cli_admin.main(base_argv + ["activate", SECOND_SECRET_PATH, "--version", "rv_20260704_api"])
    capsys.readouterr()

    passing_manifest = tmp_path / "passing.yaml"
    passing_manifest.write_text(
        f"""
DATABASE_URL: {SECRET_PATH}
API_TOKEN: {SECOND_SECRET_PATH}
LOG_LEVEL:
  secret: false
  default: info
""".strip(),
        encoding="utf-8",
    )
    exit_code = cli_admin.main(base_argv + ["env", "check", str(passing_manifest)])
    assert exit_code == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is True
    assert payload["checked_secret"] == 2
    assert payload["checked_non_secret"] == 1
    assert payload["skipped_optional"] == 0
    assert payload["failures"] == []


def test_env_check_counts_optional_non_secret_as_non_secret(fake_redis: FakeRedis, tmp_path, capsys) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
LOG_LEVEL:
  secret: false
  optional: true
  default: info
""".strip(),
        encoding="utf-8",
    )

    exit_code = cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "env",
            "check",
            str(manifest_path),
        ]
    )
    assert exit_code == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is True
    assert payload["checked_secret"] == 0
    assert payload["checked_non_secret"] == 1
    assert payload["skipped_optional"] == 0
    assert payload["failures"] == []


def test_env_check_reports_env_mismatch(fake_redis: FakeRedis, tmp_path, capsys) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(f"DATABASE_URL: {SECRET_PATH}", encoding="utf-8")

    exit_code = cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "env",
            "check",
            str(manifest_path),
            "--env",
            "staging",
        ]
    )
    assert exit_code == 1
    payload = json.loads(capsys.readouterr().out)
    assert payload["env"] == "staging"
    assert payload["failures"] == [
        {"env_var": "DATABASE_URL", "path": SECRET_PATH, "reason": "env_mismatch"}
    ]


def test_env_check_rejects_empty_env_flag(fake_redis: FakeRedis, tmp_path) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(f"DATABASE_URL: {SECRET_PATH}", encoding="utf-8")

    with pytest.raises(SystemExit) as excinfo:
        cli_admin.main(
            [
                "--redis-url",
                "redis://example/0",
                "--redis-key-prefix",
                "lag",
                "--master-key-fd",
                "3",
                "env",
                "check",
                str(manifest_path),
                "--env",
                "",
            ]
        )
    assert "runtime vault env is required" in str(excinfo.value)


def test_env_check_reports_decrypt_failed_with_wrong_master_key(fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, tmp_path, capsys) -> None:
    monkeypatch.setenv("WM_SECRET_VALUE", "postgres://user:pass@db/v1")
    base_argv = [
        "--redis-url",
        "redis://example/0",
        "--redis-key-prefix",
        "lag",
        "--master-key-fd",
        "3",
    ]
    cli_admin.main(
        base_argv
        + ["write", SECRET_PATH, "--value-env", "WM_SECRET_VALUE", "--activate", "--version", "rv_20260704_v1"]
    )
    capsys.readouterr()

    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(f"DATABASE_URL: {SECRET_PATH}", encoding="utf-8")

    monkeypatch.setattr(cli_admin, "load_master_key", lambda **_kwargs: b"fedcba9876543210fedcba9876543210")
    exit_code = cli_admin.main(base_argv + ["env", "check", str(manifest_path)])
    assert exit_code == 1
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is False
    assert payload["failures"] == [
        {"env_var": "DATABASE_URL", "path": SECRET_PATH, "reason": "decrypt_failed"}
    ]


def test_env_check_required_secret_without_path_fails_not_skipped(
    fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    # Manifest loading enforces a string path for secret bindings, so a required
    # secret with path=None is only reachable if that invariant breaks upstream;
    # inject the state directly to pin the defensive behaviour.
    manifest = RuntimeVaultManifest(
        bindings=[
            RuntimeVaultManifestBinding(
                env_var="DATABASE_URL",
                path=None,
                required=True,
                version=None,
            ),
            RuntimeVaultManifestBinding(
                env_var="LOG_LEVEL",
                path=None,
                required=True,
                version=None,
                secret=False,
                default="info",
            ),
        ]
    )
    monkeypatch.setattr(cli_admin, "load_runtime_vault_manifest", lambda _path, **_kwargs: manifest)

    exit_code = cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "env",
            "check",
            "unused-by-monkeypatch.yaml",
        ]
    )
    assert exit_code == 1
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is False
    assert payload["checked_secret"] == 1
    assert payload["checked_non_secret"] == 1
    assert payload["skipped_optional"] == 0
    assert payload["failures"] == [
        {"env_var": "DATABASE_URL", "path": None, "reason": "required_secret_without_path"}
    ]


def test_env_check_required_template_without_env_reports_path_none_through_real_seam(
    fake_redis: FakeRedis, tmp_path, capsys
) -> None:
    # Drives the required-secret path-None case through the REAL templating+load
    # seam (no monkeypatch of load_runtime_vault_manifest): a `{env}` template for
    # a required secret with no --env supplied must resolve to path=None and be
    # reported as required_secret_without_path.
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
DATABASE_URL:
  vault_path_template: "{env}/wm-lag/DATABASE_URL"
""".strip(),
        encoding="utf-8",
    )

    exit_code = cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "env",
            "check",
            str(manifest_path),
        ]
    )
    assert exit_code == 1
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is False
    assert payload["checked_secret"] == 1
    assert payload["failures"] == [
        {"env_var": "DATABASE_URL", "path": None, "reason": "required_secret_without_path"}
    ]


def test_env_check_resolves_template_path_with_env(
    fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, tmp_path, capsys
) -> None:
    monkeypatch.setenv("WM_SECRET_VALUE", "postgres://user:pass@db/dev")
    base_argv = [
        "--redis-url",
        "redis://example/0",
        "--redis-key-prefix",
        "lag",
        "--master-key-fd",
        "3",
    ]
    cli_admin.main(
        base_argv
        + [
            "write",
            "dev/wm-lag/DATABASE_URL",
            "--value-env",
            "WM_SECRET_VALUE",
            "--activate",
            "--version",
            "rv_20260704_dev",
        ]
    )
    capsys.readouterr()

    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
service: wm-lag
DATABASE_URL:
  vault_path_template: "{env}/{service}/DATABASE_URL"
""".strip(),
        encoding="utf-8",
    )

    exit_code = cli_admin.main(base_argv + ["env", "check", str(manifest_path), "--env", "dev"])
    assert exit_code == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is True
    assert payload["env"] == "dev"
    assert payload["checked_secret"] == 1
    assert payload["failures"] == []


def test_env_validate_flags_service_placeholder_without_declaration(tmp_path) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
DATABASE_URL:
  vault_path_template: "{env}/{service}/DATABASE_URL"
""".strip(),
        encoding="utf-8",
    )

    with pytest.raises(SystemExit) as excinfo:
        cli_admin.main(["env", "validate", str(manifest_path)])
    assert "no top-level service is declared" in str(excinfo.value)


def test_env_check_skipped_optional_counts_only_non_required(
    fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    manifest = RuntimeVaultManifest(
        bindings=[
            RuntimeVaultManifestBinding(
                env_var="OPTIONAL_WITH_PATH",
                path=SECRET_PATH,
                required=False,
                version=None,
            ),
            RuntimeVaultManifestBinding(
                env_var="OPTIONAL_WITHOUT_PATH",
                path=None,
                required=False,
                version=None,
            ),
        ]
    )
    monkeypatch.setattr(cli_admin, "load_runtime_vault_manifest", lambda _path, **_kwargs: manifest)

    exit_code = cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "env",
            "check",
            "unused-by-monkeypatch.yaml",
        ]
    )
    assert exit_code == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is True
    assert payload["checked_secret"] == 0
    assert payload["checked_non_secret"] == 0
    assert payload["skipped_optional"] == 2
    assert payload["failures"] == []


def test_dev_key_uses_dev_path_and_allows(
    fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    captured: dict[str, object] = {}

    def capturing_load_master_key(**kwargs):
        captured.update(kwargs)
        return RAW_MASTER_KEY

    monkeypatch.setattr(cli_admin, "load_master_key", capturing_load_master_key)

    exit_code = cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--dev-key",
            "list",
            "prod/wm-lag",
        ]
    )

    assert exit_code == 0
    assert captured["allow_dev_key"] is True
    assert captured["master_key_file"] == str(tmp_path / ".wmah-key-vault" / "master.key")


def test_dev_key_does_not_override_explicit_master_key_file(
    fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch
) -> None:
    captured: dict[str, object] = {}

    def capturing_load_master_key(**kwargs):
        captured.update(kwargs)
        return RAW_MASTER_KEY

    monkeypatch.setattr(cli_admin, "load_master_key", capturing_load_master_key)

    exit_code = cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--dev-key",
            "--master-key-file",
            "/run/credentials/wm-secret/master.key",
            "list",
            "prod/wm-lag",
        ]
    )

    assert exit_code == 0
    assert captured["allow_dev_key"] is True
    assert captured["master_key_file"] == "/run/credentials/wm-secret/master.key"


def test_redis_url_env_fallback_supplies_connection(fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    monkeypatch.setenv("WM_RUNTIME_VAULT_REDIS_URL", "redis://env-host:6379/13")

    exit_code = cli_admin.main(
        [
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "list",
            "prod/wm-lag",
        ]
    )

    assert exit_code == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["prefix"] == "prod/wm-lag"
    assert payload["paths"] == []


def test_redis_url_flag_takes_precedence_over_env(monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    captured_urls: list[str] = []
    redis_client = FakeRedis()

    def capturing_from_url(url: str, *_args, **_kwargs) -> FakeRedis:
        captured_urls.append(url)
        return redis_client

    monkeypatch.setattr(cli_admin.redis, "from_url", capturing_from_url)
    monkeypatch.setattr(cli_admin, "load_master_key", lambda **_kwargs: RAW_MASTER_KEY)
    monkeypatch.setenv("WM_RUNTIME_VAULT_REDIS_URL", "redis://env-host:6379/13")

    exit_code = cli_admin.main(
        [
            "--redis-url",
            "redis://flag-host:6379/13",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "list",
            "prod/wm-lag",
        ]
    )

    assert exit_code == 0
    assert captured_urls == ["redis://flag-host:6379/13"]


COMMA_PAIR_PASSWORD = "CANARY-cli-redis-pw"
COMMA_PAIR = (
    f"redis://etl:{COMMA_PAIR_PASSWORD}@a:6379/13,redis://etl:{COMMA_PAIR_PASSWORD}@b:6379/13"
)


def test_a_comma_joined_redis_url_env_is_refused_before_any_redis_call(
    monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    opened: list[str] = []

    def recording_from_url(url: str, *_args, **_kwargs) -> FakeRedis:
        opened.append(url)
        return FakeRedis()

    monkeypatch.setattr(cli_admin.redis, "from_url", recording_from_url)
    monkeypatch.setenv("WM_RUNTIME_VAULT_REDIS_URL", COMMA_PAIR)

    with pytest.raises(SystemExit) as excinfo:
        cli_admin.main(["--redis-key-prefix", "lag", "list", "prod/wm-lag"])

    # A str code: the interpreter prints it to stderr and exits 1.
    message = str(excinfo.value.code)
    assert "WM_RUNTIME_VAULT_REDIS_URL candidate #1 is not a well-formed" in message
    assert COMMA_PAIR_PASSWORD not in message + capsys.readouterr().out
    assert opened == []

    # Control: a comma inside the password is a well-formed candidate and is connected to.
    well_formed = f"redis://etl:pa,ss{COMMA_PAIR_PASSWORD}@a:6379/13"
    monkeypatch.setenv("WM_RUNTIME_VAULT_REDIS_URL", well_formed)
    assert cli_admin.main(["--redis-key-prefix", "lag", "list", "prod/wm-lag"]) == 0
    assert opened == [well_formed]


def test_env_validate_does_not_read_the_redis_url_env(tmp_path, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    # It never connects, so a malformed variable it does not use must not stop it.
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text("DATABASE_URL: prod/wm-lag/DATABASE_URL", encoding="utf-8")
    monkeypatch.setenv("WM_RUNTIME_VAULT_REDIS_URL", COMMA_PAIR)

    assert cli_admin.main(["env", "validate", str(manifest_path)]) == 0
    assert json.loads(capsys.readouterr().out)["ok"] is True


def test_missing_redis_url_flag_and_env_keeps_existing_error(fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("WM_RUNTIME_VAULT_REDIS_URL", raising=False)

    with pytest.raises(SystemExit) as excinfo:
        cli_admin.main(
            [
                "--redis-key-prefix",
                "lag",
                "--master-key-fd",
                "3",
                "list",
                "prod/wm-lag",
            ]
        )

    assert "--redis-url and --redis-key-prefix are required" in str(excinfo.value)


def test_env_check_counts_removals_apart_from_non_secret_bindings(
    fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    """Removal bindings carry secret=False; the counters must not merge them.

    "we inject a fixed value" and "we take the variable away" are different
    operational facts, so collapsing both into checked_non_secret would hide
    every removal an operator declared.
    """
    manifest = RuntimeVaultManifest(
        bindings=[
            RuntimeVaultManifestBinding(
                env_var="LOG_LEVEL",
                path=None,
                required=True,
                version=None,
                secret=False,
                default="info",
            ),
            RuntimeVaultManifestBinding(
                env_var="PREFECT_API_KEY",
                path=None,
                required=False,
                version=None,
                secret=False,
                default=None,
                remove=True,
            ),
            RuntimeVaultManifestBinding(
                env_var="PREFECT_API_AUTH_STRING",
                path=None,
                required=False,
                version=None,
                secret=False,
                default=None,
                remove=True,
            ),
        ]
    )
    monkeypatch.setattr(cli_admin, "load_runtime_vault_manifest", lambda _path, **_kwargs: manifest)

    exit_code = cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "env",
            "check",
            "unused-by-monkeypatch.yaml",
        ]
    )

    assert exit_code == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is True
    assert payload["declared_removed"] == 2
    assert payload["checked_non_secret"] == 1
    assert payload["checked_secret"] == 0
    assert payload["skipped_optional"] == 0
    assert payload["failures"] == []
