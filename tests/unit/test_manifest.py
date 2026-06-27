from __future__ import annotations

from pathlib import Path

import pytest

from wm_runtime_vault.manifest import (
    RuntimeVaultRunnerError,
    _parse_simple_yaml_mapping,
    load_runtime_vault_manifest,
)


def test_load_runtime_vault_manifest_parses_required_optional_and_active_only_versions(tmp_path: Path) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
DATABASE_URL:
  path: prod/wm-lag/DATABASE_URL
  required: true
  version: rv_20260627_a
OPTIONAL_FLAG:
  path: prod/wm-lag/OPTIONAL_FLAG
  optional: true
ACTIVE_VALUE: prod/wm-lag/ACTIVE_VALUE
LATEST_ALIAS:
  path: prod/wm-lag/LATEST_ALIAS
  version: latest
""".strip(),
        encoding="utf-8",
    )

    manifest = load_runtime_vault_manifest(str(manifest_path))
    assert [(binding.env_var, binding.path, binding.required, binding.version) for binding in manifest.bindings] == [
        ("DATABASE_URL", "prod/wm-lag/DATABASE_URL", True, "rv_20260627_a"),
        ("OPTIONAL_FLAG", "prod/wm-lag/OPTIONAL_FLAG", False, None),
        ("ACTIVE_VALUE", "prod/wm-lag/ACTIVE_VALUE", True, None),
        ("LATEST_ALIAS", "prod/wm-lag/LATEST_ALIAS", True, None),
    ]


def test_load_runtime_vault_manifest_honors_explicit_env_and_secrets_sections(tmp_path: Path) -> None:
    explicit_env = tmp_path / "explicit-env.yaml"
    explicit_env.write_text(
        """
env: {}
DATABASE_URL: prod/wm-lag/DATABASE_URL
""".strip(),
        encoding="utf-8",
    )
    with pytest.raises(RuntimeVaultRunnerError, match="must define at least one binding"):
        load_runtime_vault_manifest(str(explicit_env))

    explicit_secrets = tmp_path / "explicit-secrets.yaml"
    explicit_secrets.write_text(
        """
env: null
secrets:
  DATABASE_URL: prod/wm-lag/DATABASE_URL
""".strip(),
        encoding="utf-8",
    )
    with pytest.raises(RuntimeVaultRunnerError, match="env section must be a mapping"):
        load_runtime_vault_manifest(str(explicit_secrets))


def test_load_runtime_vault_manifest_rejects_duplicate_flags_and_forbidden_env_vars(tmp_path: Path) -> None:
    bad_flags = tmp_path / "bad-flags.yaml"
    bad_flags.write_text(
        """
BAD_BINDING:
  path: prod/wm-lag/BAD_BINDING
  required: true
  optional: false
""".strip(),
        encoding="utf-8",
    )
    with pytest.raises(RuntimeVaultRunnerError, match="cannot set both required and optional"):
        load_runtime_vault_manifest(str(bad_flags))

    for env_var in ("LAG_PROVIDER_API_KEY", "PATH", "DYLD_LIBRARY_PATH"):
        forbidden = tmp_path / f"forbidden-{env_var}.yaml"
        forbidden.write_text(
            f"""
{env_var}:
  path: prod/wm-lag/DATABASE_URL
""".strip(),
            encoding="utf-8",
        )
        with pytest.raises(RuntimeVaultRunnerError, match="bootstrap-protected env var"):
            load_runtime_vault_manifest(str(forbidden))


def test_load_runtime_vault_manifest_rejects_duplicate_keys_in_yaml_and_fallback_parser(tmp_path: Path) -> None:
    duplicate_binding = tmp_path / "duplicate-binding.yaml"
    duplicate_binding.write_text(
        """
DATABASE_URL: prod/wm-lag/DATABASE_URL
DATABASE_URL: prod/wm-lag/OTHER_DATABASE_URL
""".strip(),
        encoding="utf-8",
    )
    with pytest.raises(RuntimeVaultRunnerError, match="duplicate manifest key 'DATABASE_URL'"):
        load_runtime_vault_manifest(str(duplicate_binding))

    with pytest.raises(RuntimeVaultRunnerError, match="duplicate manifest key 'path'"):
        _parse_simple_yaml_mapping(
            """
DATABASE_URL:
  path: prod/wm-lag/DATABASE_URL
  path: prod/wm-lag/OTHER_DATABASE_URL
""".strip()
        )