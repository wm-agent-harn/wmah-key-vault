from __future__ import annotations

import builtins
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

    # Only execute-environment hijack vectors stay forbidden.
    for env_var in ("PATH", "PYTHONPATH", "WM_RUNTIME_VAULT_INHERITED_FDS", "DYLD_LIBRARY_PATH", "LD_PRELOAD"):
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


def test_load_runtime_vault_manifest_allows_crown_jewel_bindings(tmp_path: Path) -> None:
    # The gateway crown jewels are now vault-managed like any other secret; they
    # are no longer excluded from manifest binding (only execve-safety vars are).
    manifest_path = tmp_path / "crown-jewels.yaml"
    manifest_path.write_text(
        """
LAG_PROVIDER_API_KEY:
  path: prod/wm-lag/LAG_PROVIDER_API_KEY
LAG_SECRET_PEPPER:
  path: prod/wm-lag/LAG_SECRET_PEPPER
LAG_ADMIN_TOKEN:
  path: prod/wm-lag/LAG_ADMIN_TOKEN
""".strip(),
        encoding="utf-8",
    )

    manifest = load_runtime_vault_manifest(str(manifest_path))
    assert [(binding.env_var, binding.path) for binding in manifest.bindings] == [
        ("LAG_PROVIDER_API_KEY", "prod/wm-lag/LAG_PROVIDER_API_KEY"),
        ("LAG_SECRET_PEPPER", "prod/wm-lag/LAG_SECRET_PEPPER"),
        ("LAG_ADMIN_TOKEN", "prod/wm-lag/LAG_ADMIN_TOKEN"),
    ]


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

def test_load_runtime_vault_manifest_parses_metadata_fields_and_shorthand_defaults(tmp_path: Path) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
DATABASE_URL:
  path: prod/wm-lag/DATABASE_URL
  description: primary database connection string
  owner: wm-infra
SHORTHAND: prod/wm-lag/SHORTHAND
""".strip(),
        encoding="utf-8",
    )

    manifest = load_runtime_vault_manifest(str(manifest_path))
    dict_binding, shorthand_binding = manifest.bindings
    assert dict_binding.description == "primary database connection string"
    assert dict_binding.owner == "wm-infra"
    assert dict_binding.secret is True
    assert dict_binding.default is None
    assert shorthand_binding.description is None
    assert shorthand_binding.owner is None
    assert shorthand_binding.secret is True
    assert shorthand_binding.default is None
    assert shorthand_binding.required is True


def test_load_runtime_vault_manifest_parses_non_secret_binding_with_default(tmp_path: Path) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
LOG_LEVEL:
  secret: false
  default: info
  description: plain config, never stored in vault
""".strip(),
        encoding="utf-8",
    )

    manifest = load_runtime_vault_manifest(str(manifest_path))
    binding = manifest.bindings[0]
    assert binding.secret is False
    assert binding.default == "info"
    assert binding.path is None
    assert binding.version is None
    assert binding.required is True


def test_load_runtime_vault_manifest_rejects_invalid_secret_default_combinations(tmp_path: Path) -> None:
    cases = [
        (
            "no-default",
            """
LOG_LEVEL:
  secret: false
""",
            "requires a default when secret is false",
        ),
        (
            "path-on-non-secret",
            """
LOG_LEVEL:
  secret: false
  default: info
  path: prod/wm-lag/LOG_LEVEL
""",
            "must not set path when secret is false",
        ),
        (
            "version-on-non-secret",
            """
LOG_LEVEL:
  secret: false
  default: info
  version: rv_20260701_v1
""",
            "must not set version when secret is false",
        ),
        (
            "default-on-secret",
            """
DATABASE_URL:
  path: prod/wm-lag/DATABASE_URL
  default: postgres://localhost/dev
""",
            "must not set default when secret is true",
        ),
        (
            "non-string-default",
            """
HTTP_PORT:
  secret: false
  default: 8080
""",
            "HTTP_PORT.default must be a non-empty string",
        ),
        (
            "non-string-description",
            """
DATABASE_URL:
  path: prod/wm-lag/DATABASE_URL
  description: true
""",
            "DATABASE_URL.description must be a non-empty string",
        ),
    ]
    for name, body, match in cases:
        manifest_path = tmp_path / f"{name}.yaml"
        manifest_path.write_text(body.strip(), encoding="utf-8")
        with pytest.raises(RuntimeVaultRunnerError, match=match):
            load_runtime_vault_manifest(str(manifest_path))


def test_load_runtime_vault_manifest_resolves_path_template_with_env_and_service(tmp_path: Path) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
service: wm-lag
DATABASE_URL:
  vault_path_template: "{env}/{service}/DATABASE_URL"
""".strip(),
        encoding="utf-8",
    )

    dev = load_runtime_vault_manifest(str(manifest_path), env="dev")
    binding = dev.bindings[0]
    assert binding.path == "dev/wm-lag/DATABASE_URL"
    assert binding.vault_path_template == "{env}/{service}/DATABASE_URL"
    assert binding.required is True

    prod = load_runtime_vault_manifest(str(manifest_path), env="prod")
    assert prod.bindings[0].path == "prod/wm-lag/DATABASE_URL"


def test_load_runtime_vault_manifest_leaves_template_path_none_when_env_absent(tmp_path: Path) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
DATABASE_URL:
  vault_path_template: "{env}/wm-lag/DATABASE_URL"
""".strip(),
        encoding="utf-8",
    )

    manifest = load_runtime_vault_manifest(str(manifest_path))
    binding = manifest.bindings[0]
    assert binding.path is None
    assert binding.required is True
    assert binding.vault_path_template == "{env}/wm-lag/DATABASE_URL"


def test_load_runtime_vault_manifest_rejects_template_and_path_together(tmp_path: Path) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
DATABASE_URL:
  vault_path_template: "{env}/wm-lag/DATABASE_URL"
  path: prod/wm-lag/DATABASE_URL
""".strip(),
        encoding="utf-8",
    )

    with pytest.raises(RuntimeVaultRunnerError, match="cannot set both vault_path_template and path"):
        load_runtime_vault_manifest(str(manifest_path), env="prod")


def test_load_runtime_vault_manifest_rejects_unknown_template_placeholder(tmp_path: Path) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
DATABASE_URL:
  vault_path_template: "{env}/{team}/DATABASE_URL"
""".strip(),
        encoding="utf-8",
    )

    with pytest.raises(RuntimeVaultRunnerError, match=r"unknown path template placeholder \{team\}"):
        load_runtime_vault_manifest(str(manifest_path), env="prod")


def test_load_runtime_vault_manifest_rejects_service_placeholder_without_declaration(tmp_path: Path) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
DATABASE_URL:
  vault_path_template: "{env}/{service}/DATABASE_URL"
""".strip(),
        encoding="utf-8",
    )

    with pytest.raises(RuntimeVaultRunnerError, match="no top-level service is declared"):
        load_runtime_vault_manifest(str(manifest_path), env="prod")


def test_load_runtime_vault_manifest_rejects_template_on_non_secret_binding(tmp_path: Path) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
LOG_LEVEL:
  secret: false
  default: info
  vault_path_template: "{env}/wm-lag/LOG_LEVEL"
""".strip(),
        encoding="utf-8",
    )

    with pytest.raises(RuntimeVaultRunnerError, match="must not set vault_path_template when secret is false"):
        load_runtime_vault_manifest(str(manifest_path), env="prod")


def test_load_runtime_vault_manifest_rejects_empty_top_level_service(tmp_path: Path) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
service: "  "
DATABASE_URL: prod/wm-lag/DATABASE_URL
""".strip(),
        encoding="utf-8",
    )

    with pytest.raises(RuntimeVaultRunnerError, match="manifest service must be a non-empty string"):
        load_runtime_vault_manifest(str(manifest_path))


def test_fallback_parser_parses_numeric_scalars_like_yaml() -> None:
    parsed = _parse_simple_yaml_mapping(
        """
HTTP_PORT:
  secret: false
  default: 8080
RATIO:
  secret: false
  default: 0.25
DATABASE_URL:
  path: prod/wm-lag/DATABASE_URL
  required: 1
""".strip()
    )
    assert parsed["HTTP_PORT"]["default"] == 8080
    assert isinstance(parsed["HTTP_PORT"]["default"], int)
    assert parsed["RATIO"]["default"] == 0.25
    assert isinstance(parsed["RATIO"]["default"], float)
    assert parsed["DATABASE_URL"]["required"] == 1
    assert isinstance(parsed["DATABASE_URL"]["required"], int)
    assert parsed["DATABASE_URL"]["path"] == "prod/wm-lag/DATABASE_URL"


def test_load_runtime_vault_manifest_parses_removal_binding(tmp_path: Path) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
PREFECT_API_KEY:
  remove: true
  description: control-plane credential must not reach the job child
  owner: platform
""".strip(),
        encoding="utf-8",
    )

    manifest = load_runtime_vault_manifest(str(manifest_path))
    binding = manifest.bindings[0]
    assert binding.remove is True
    assert binding.env_var == "PREFECT_API_KEY"
    assert binding.description == "control-plane credential must not reach the job child"
    assert binding.owner == "platform"
    # A removal supplies no value and is idempotent, so it must not look like
    # either an injection or a requirement to any consumer of the binding.
    assert binding.secret is False
    assert binding.default is None
    assert binding.path is None
    assert binding.version is None
    assert binding.required is False


def test_load_runtime_vault_manifest_defaults_remove_to_false(tmp_path: Path) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
DATABASE_URL: prod/wm-lag/DATABASE_URL
LOG_LEVEL:
  secret: false
  default: info
PINNED:
  path: prod/wm-lag/DATABASE_URL
  version: rv_20260701_v1
""".strip(),
        encoding="utf-8",
    )

    manifest = load_runtime_vault_manifest(str(manifest_path))
    assert [binding.remove for binding in manifest.bindings] == [False, False, False]


def test_load_runtime_vault_manifest_honors_explicit_remove_false(tmp_path: Path) -> None:
    """`remove: false` is inert — the binding is parsed by its remaining fields."""
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
DATABASE_URL:
  remove: false
  path: prod/wm-lag/DATABASE_URL
""".strip(),
        encoding="utf-8",
    )

    binding = load_runtime_vault_manifest(str(manifest_path)).bindings[0]
    assert binding.remove is False
    assert binding.path == "prod/wm-lag/DATABASE_URL"
    assert binding.secret is True
    assert binding.required is True


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("path", "prod/wm-lag/DATABASE_URL"),
        ("runtime_vault_path", "prod/wm-lag/DATABASE_URL"),
        ("vault_path_template", '"{env}/wm-lag/DATABASE_URL"'),
        ("version", "rv_20260701_v1"),
        ("selector", "rv_20260701_v1"),
        ("default", "info"),
        ("secret", "false"),
        ("required", "true"),
        ("optional", "true"),
    ],
)
def test_load_runtime_vault_manifest_rejects_remove_with_conflicting_field(
    tmp_path: Path, field: str, value: str
) -> None:
    """Every field that would be silently ignored under `remove: true` is rejected.

    Parametrized rather than looped so a failure names the one field that
    regressed instead of stopping at the first.
    """
    manifest_path = tmp_path / f"runtime-vault-{field}.yaml"
    manifest_path.write_text(
        f"""
PREFECT_API_KEY:
  remove: true
  {field}: {value}
""".strip(),
        encoding="utf-8",
    )

    with pytest.raises(RuntimeVaultRunnerError) as excinfo:
        load_runtime_vault_manifest(str(manifest_path))
    message = str(excinfo.value)
    assert "when remove is true" in message
    assert field in message


def test_load_runtime_vault_manifest_reports_every_conflicting_field_with_remove(tmp_path: Path) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
PREFECT_API_KEY:
  remove: true
  path: prod/wm-lag/DATABASE_URL
  required: true
""".strip(),
        encoding="utf-8",
    )

    with pytest.raises(RuntimeVaultRunnerError) as excinfo:
        load_runtime_vault_manifest(str(manifest_path))
    message = str(excinfo.value)
    assert "path" in message
    assert "required" in message


def test_load_runtime_vault_manifest_rejects_non_boolean_remove(tmp_path: Path) -> None:
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
PREFECT_API_KEY:
  remove: maybe
""".strip(),
        encoding="utf-8",
    )

    with pytest.raises(RuntimeVaultRunnerError, match="PREFECT_API_KEY.remove must be boolean"):
        load_runtime_vault_manifest(str(manifest_path))


def test_load_runtime_vault_manifest_rejects_removal_of_protected_env_var(tmp_path: Path) -> None:
    """The forbidden-target guard runs before `remove` is even read."""
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
PATH:
  remove: true
""".strip(),
        encoding="utf-8",
    )

    with pytest.raises(RuntimeVaultRunnerError, match="bootstrap-protected env var"):
        load_runtime_vault_manifest(str(manifest_path))


@pytest.mark.parametrize("field", ["path", "default", "secret", "required", "optional", "version"])
def test_load_runtime_vault_manifest_rejects_explicitly_null_field_with_remove(
    tmp_path: Path, field: str
) -> None:
    """`default: null` is still a field the author wrote expecting it to mean something.

    A presence test written as `raw.get(field) is not None` would accept every one of
    these, so the rule would hold only for the spellings someone happened to try.
    """
    manifest_path = tmp_path / f"runtime-vault-null-{field}.yaml"
    manifest_path.write_text(
        f"""
PREFECT_API_KEY:
  remove: true
  {field}: null
""".strip(),
        encoding="utf-8",
    )

    with pytest.raises(RuntimeVaultRunnerError) as excinfo:
        load_runtime_vault_manifest(str(manifest_path))
    assert field in str(excinfo.value)


def test_load_runtime_vault_manifest_rejects_unknown_field_with_remove(tmp_path: Path) -> None:
    """The rule is an allowlist, so a field nobody anticipated is rejected too.

    A denylist of known-conflicting names would accept this silently — the parser
    ignores unrecognized keys — which is the failure the rule exists to prevent.
    """
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
PREFECT_API_KEY:
  remove: true
  pathh: prod/wm-lag/DATABASE_URL
""".strip(),
        encoding="utf-8",
    )

    with pytest.raises(RuntimeVaultRunnerError, match="pathh"):
        load_runtime_vault_manifest(str(manifest_path))


def test_load_runtime_vault_manifest_parses_removal_without_pyyaml(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The hand-rolled fallback parser must read `remove: true` the same way.

    `_load_yaml_data` falls back to `_parse_simple_yaml_mapping` when PyYAML is
    absent. Every other manifest test runs with PyYAML installed, so without this
    the fallback path would ship unexercised on a new keyword.
    """
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
DATABASE_URL:
  path: prod/wm-lag/DATABASE_URL
PREFECT_API_KEY:
  remove: true
  description: withheld from the job child
""".strip(),
        encoding="utf-8",
    )

    real_import = builtins.__import__

    def no_yaml(name, *args, **kwargs):
        if name == "yaml":
            raise ImportError("forced: exercise the fallback parser")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", no_yaml)
    manifest = load_runtime_vault_manifest(str(manifest_path))

    by_var = {binding.env_var: binding for binding in manifest.bindings}
    assert by_var["PREFECT_API_KEY"].remove is True
    assert by_var["PREFECT_API_KEY"].description == "withheld from the job child"
    assert by_var["DATABASE_URL"].remove is False
    assert by_var["DATABASE_URL"].path == "prod/wm-lag/DATABASE_URL"


def test_load_runtime_vault_manifest_rejects_conflicting_field_without_pyyaml(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The fallback parser must reach the same rejection, not just the same acceptance."""
    manifest_path = tmp_path / "runtime-vault.yaml"
    manifest_path.write_text(
        """
PREFECT_API_KEY:
  remove: true
  default: info
""".strip(),
        encoding="utf-8",
    )

    real_import = builtins.__import__

    def no_yaml(name, *args, **kwargs):
        if name == "yaml":
            raise ImportError("forced: exercise the fallback parser")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", no_yaml)
    with pytest.raises(RuntimeVaultRunnerError, match="default"):
        load_runtime_vault_manifest(str(manifest_path))
