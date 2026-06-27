from __future__ import annotations

from pathlib import Path

import pytest

from wm_runtime_vault.manifest import RuntimeVaultRunnerError, load_runtime_vault_manifest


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

    forbidden = tmp_path / "forbidden.yaml"
    forbidden.write_text(
        """
LAG_PROVIDER_API_KEY:
  path: prod/wm-lag/DATABASE_URL
""".strip(),
        encoding="utf-8",
    )
    with pytest.raises(RuntimeVaultRunnerError, match="gateway-only or bootstrap-protected env var"):
        load_runtime_vault_manifest(str(forbidden))
