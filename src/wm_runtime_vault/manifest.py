from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from wm_runtime_vault.store import LATEST_VERSION, canonical_runtime_vault_path, canonical_specific_version

# Only execute-environment variables that could hijack the exec'd process stay
# forbidden from vault injection. Application secrets — including the gateway
# crown jewels (LAG_PROVIDER_API_KEY / LAG_SECRET_PEPPER / LAG_ADMIN_TOKEN) — are
# managed like any other vault secret, so env-var management is centralized in
# the vault rather than split across the platform.
RUNTIME_VAULT_FORBIDDEN_ENV_VARS = frozenset(
    {
        "PATH",
        "PYTHONHOME",
        "PYTHONPATH",
        "WM_RUNTIME_VAULT_INHERITED_FDS",
    }
)
RUNTIME_VAULT_FORBIDDEN_ENV_VAR_PREFIXES = (
    "DYLD_",
    "LD_",
)

_TEMPLATE_PLACEHOLDER_RE = re.compile(r"\{([^{}]*)\}")


class RuntimeVaultRunnerError(Exception):
    """Raised when manifest/bootstrap preparation fails."""


@dataclass(frozen=True)
class RuntimeVaultManifestBinding:
    env_var: str
    path: str | None
    required: bool
    version: str | None
    description: str | None = None
    owner: str | None = None
    secret: bool = True
    default: str | None = None
    vault_path_template: str | None = None
    remove: bool = False

    @property
    def uses_active(self) -> bool:
        return self.version is None


@dataclass(frozen=True)
class RuntimeVaultManifest:
    bindings: list[RuntimeVaultManifestBinding]



def load_runtime_vault_manifest(
    path: str,
    *,
    env: str | None = None,
    service: str | None = None,
) -> RuntimeVaultManifest:
    manifest_path = Path(path)
    try:
        text = manifest_path.read_text(encoding="utf-8")
    except OSError as exc:
        raise RuntimeVaultRunnerError(f"failed to read runtime vault manifest {path}") from exc
    try:
        data = _load_yaml_data(text)
    except Exception as exc:
        raise RuntimeVaultRunnerError(f"failed to parse runtime vault manifest {path}: {exc}") from exc
    if not isinstance(data, dict):
        raise RuntimeVaultRunnerError("runtime vault manifest must be a mapping")
    manifest_service = _resolve_manifest_service(data, service)
    if "env" in data:
        source = data["env"]
    elif "secrets" in data:
        source = data["secrets"]
    else:
        source = {key: value for key, value in data.items() if key != "service"}
    if not isinstance(source, dict):
        raise RuntimeVaultRunnerError("runtime vault manifest env section must be a mapping")
    bindings: list[RuntimeVaultManifestBinding] = []
    for env_var, raw_binding in source.items():
        bindings.append(_parse_binding(str(env_var), raw_binding, env=env, service=manifest_service))
    if not bindings:
        raise RuntimeVaultRunnerError("runtime vault manifest must define at least one binding")
    return RuntimeVaultManifest(bindings=bindings)


def _resolve_manifest_service(data: dict[str, Any], service_override: str | None) -> str | None:
    raw_service = data.get("service")
    if raw_service is None:
        return service_override
    if not isinstance(raw_service, str) or not raw_service.strip():
        raise RuntimeVaultRunnerError("runtime vault manifest service must be a non-empty string")
    return raw_service.strip()



def is_runtime_vault_forbidden_env_var(env_var: str) -> bool:
    normalized = env_var.strip().upper()
    return normalized in RUNTIME_VAULT_FORBIDDEN_ENV_VARS or normalized.startswith(
        RUNTIME_VAULT_FORBIDDEN_ENV_VAR_PREFIXES
    )



def _parse_binding(
    env_var: str,
    raw_binding: Any,
    *,
    env: str | None = None,
    service: str | None = None,
) -> RuntimeVaultManifestBinding:
    normalized_env_var = _validate_env_var_target(env_var)
    if isinstance(raw_binding, str):
        return RuntimeVaultManifestBinding(
            env_var=normalized_env_var,
            path=canonical_runtime_vault_path(raw_binding),
            required=True,
            version=None,
        )
    if not isinstance(raw_binding, dict):
        raise RuntimeVaultRunnerError(f"manifest binding for {normalized_env_var} must be a string or mapping")
    description = _optional_string_field(normalized_env_var, raw_binding, "description")
    owner = _optional_string_field(normalized_env_var, raw_binding, "owner")
    if _parse_optional_bool(normalized_env_var, raw_binding, "remove"):
        return _parse_removal_binding(normalized_env_var, raw_binding, description=description, owner=owner)
    default = _optional_string_field(normalized_env_var, raw_binding, "default")
    raw_secret = raw_binding.get("secret")
    secret = True if raw_secret is None else _parse_bool(raw_secret, field_name=f"{normalized_env_var}.secret")
    required = _resolve_required_flag(normalized_env_var, raw_binding)
    if not secret:
        if raw_binding.get("path") is not None or raw_binding.get("runtime_vault_path") is not None:
            raise RuntimeVaultRunnerError(
                f"manifest binding for {normalized_env_var} must not set path when secret is false"
            )
        if raw_binding.get("vault_path_template") is not None:
            raise RuntimeVaultRunnerError(
                f"manifest binding for {normalized_env_var} must not set vault_path_template when secret is false"
            )
        if raw_binding.get("version") is not None or raw_binding.get("selector") is not None:
            raise RuntimeVaultRunnerError(
                f"manifest binding for {normalized_env_var} must not set version when secret is false"
            )
        if default is None:
            raise RuntimeVaultRunnerError(
                f"manifest binding for {normalized_env_var} requires a default when secret is false"
            )
        return RuntimeVaultManifestBinding(
            env_var=normalized_env_var,
            path=None,
            required=required,
            version=None,
            description=description,
            owner=owner,
            secret=False,
            default=default,
        )
    if default is not None:
        raise RuntimeVaultRunnerError(
            f"manifest binding for {normalized_env_var} must not set default when secret is true"
        )
    raw_template = raw_binding.get("vault_path_template")
    raw_path = raw_binding.get("path") or raw_binding.get("runtime_vault_path")
    if raw_template is not None:
        if raw_path is not None:
            raise RuntimeVaultRunnerError(
                f"manifest binding for {normalized_env_var} cannot set both vault_path_template and path"
            )
        if not isinstance(raw_template, str) or not raw_template.strip():
            raise RuntimeVaultRunnerError(
                f"manifest binding for {normalized_env_var} requires a string vault_path_template"
            )
        template = raw_template.strip()
        resolved_path = _resolve_path_template(normalized_env_var, template, env=env, service=service)
        path = canonical_runtime_vault_path(resolved_path) if resolved_path is not None else None
    else:
        template = None
        if not isinstance(raw_path, str):
            raise RuntimeVaultRunnerError(f"manifest binding for {normalized_env_var} requires a string path")
        path = canonical_runtime_vault_path(raw_path)
    raw_version = raw_binding.get("version")
    if raw_version is None:
        raw_version = raw_binding.get("selector")
    if raw_version is None or str(raw_version).strip() == "" or str(raw_version).strip() == LATEST_VERSION:
        version = None
    else:
        version = canonical_specific_version(str(raw_version))
    return RuntimeVaultManifestBinding(
        env_var=normalized_env_var,
        path=path,
        required=required,
        version=version,
        description=description,
        owner=owner,
        vault_path_template=template,
    )


# A removal supplies no value and is idempotent, so every field describing *where a
# value comes from* or *whether it must be there* is meaningless alongside it. This is
# an allowlist rather than a list of the conflicting names on purpose: `_parse_binding`
# ignores keys it does not recognize, so a denylist would silently accept both a typo
# and any field a later release adds — failing open in exactly the case the rule exists
# to catch. Only documentation fields ride along.
_REMOVAL_ALLOWED_FIELDS = frozenset({"remove", "description", "owner"})


def _parse_removal_binding(
    env_var: str,
    raw_binding: dict[str, Any],
    *,
    description: str | None,
    owner: str | None,
) -> RuntimeVaultManifestBinding:
    # Membership, not `is not None`: an explicitly-null field (`default: null`) is
    # still a field the author wrote expecting it to mean something.
    unexpected = sorted(key for key in raw_binding if key not in _REMOVAL_ALLOWED_FIELDS)
    if unexpected:
        raise RuntimeVaultRunnerError(
            f"manifest binding for {env_var} must not set {', '.join(unexpected)} when remove is true"
        )
    return RuntimeVaultManifestBinding(
        env_var=env_var,
        path=None,
        required=False,
        version=None,
        description=description,
        owner=owner,
        secret=False,
        default=None,
        remove=True,
    )


def _resolve_path_template(
    env_var: str,
    template: str,
    *,
    env: str | None,
    service: str | None,
) -> str | None:
    for match in _TEMPLATE_PLACEHOLDER_RE.finditer(template):
        name = match.group(1)
        if name not in ("env", "service"):
            raise RuntimeVaultRunnerError(
                f"manifest binding for {env_var} uses unknown path template placeholder {{{name}}}"
            )
    if "{service}" in template and service is None:
        raise RuntimeVaultRunnerError(
            f"manifest binding for {env_var} uses {{service}} but no top-level service is declared"
        )
    resolved = template
    if "{env}" in resolved:
        if env is None:
            return None
        resolved = resolved.replace("{env}", env)
    if "{service}" in resolved and service is not None:
        resolved = resolved.replace("{service}", service)
    return resolved



def _validate_env_var_target(env_var: str) -> str:
    normalized = env_var.strip()
    if not normalized or normalized != env_var:
        raise RuntimeVaultRunnerError(f"invalid env var binding name: {env_var!r}")
    if is_runtime_vault_forbidden_env_var(normalized):
        raise RuntimeVaultRunnerError(
            f"manifest binding for {env_var} targets a gateway-only or bootstrap-protected env var"
        )
    return normalized



def _optional_string_field(env_var: str, raw_binding: dict[str, Any], field: str) -> str | None:
    value = raw_binding.get(field)
    if value is None:
        return None
    if not isinstance(value, str) or not value.strip():
        raise RuntimeVaultRunnerError(f"manifest field {env_var}.{field} must be a non-empty string")
    return value



def _resolve_required_flag(env_var: str, raw_binding: dict[str, Any]) -> bool:
    required_value = raw_binding.get("required")
    optional_value = raw_binding.get("optional")
    if required_value is not None and optional_value is not None:
        raise RuntimeVaultRunnerError(f"manifest binding for {env_var} cannot set both required and optional")
    if required_value is not None:
        return _parse_bool(required_value, field_name=f"{env_var}.required")
    if optional_value is not None:
        return not _parse_bool(optional_value, field_name=f"{env_var}.optional")
    return True



def _parse_optional_bool(env_var: str, raw_binding: dict[str, Any], field: str) -> bool:
    value = raw_binding.get(field)
    if value is None:
        return False
    return _parse_bool(value, field_name=f"{env_var}.{field}")



def _parse_bool(value: Any, *, field_name: str) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered in {"true", "yes", "on", "1"}:
            return True
        if lowered in {"false", "no", "off", "0"}:
            return False
    raise RuntimeVaultRunnerError(f"manifest field {field_name} must be boolean")



def _load_yaml_data(text: str) -> Any:
    try:
        import yaml  # type: ignore
    except ImportError:
        return _parse_simple_yaml_mapping(text)

    class UniqueKeyLoader(yaml.SafeLoader):
        pass

    def _construct_mapping(loader: UniqueKeyLoader, node: Any, deep: bool = False) -> dict[str, Any]:
        mapping: dict[str, Any] = {}
        for key_node, value_node in node.value:
            key = loader.construct_object(key_node, deep=deep)
            if key in mapping:
                raise RuntimeVaultRunnerError(f"duplicate manifest key {key!r}")
            mapping[key] = loader.construct_object(value_node, deep=deep)
        return mapping

    UniqueKeyLoader.add_constructor(
        yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG,
        _construct_mapping,
    )
    return yaml.load(text, Loader=UniqueKeyLoader)



def _parse_simple_yaml_mapping(text: str) -> dict[str, Any]:
    root: dict[str, Any] = {}
    stack: list[tuple[int, dict[str, Any]]] = [(-1, root)]
    for line_number, raw_line in enumerate(text.splitlines(), start=1):
        line = raw_line.rstrip()
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if "\t" in raw_line:
            raise RuntimeVaultRunnerError(f"tabs are not supported in manifest line {line_number}")
        indent = len(raw_line) - len(raw_line.lstrip(" "))
        while len(stack) > 1 and indent <= stack[-1][0]:
            stack.pop()
        if ":" not in stripped:
            raise RuntimeVaultRunnerError(f"invalid manifest line {line_number}: {stripped}")
        key, raw_value = stripped.split(":", 1)
        key = key.strip()
        if not key:
            raise RuntimeVaultRunnerError(f"missing key in manifest line {line_number}")
        current = stack[-1][1]
        value = raw_value.strip()
        if not value:
            child: dict[str, Any] = {}
            _assign_unique_mapping_key(current, key, child, line_number=line_number)
            stack.append((indent, child))
            continue
        _assign_unique_mapping_key(current, key, _parse_scalar(value), line_number=line_number)
    return root



def _assign_unique_mapping_key(mapping: dict[str, Any], key: str, value: Any, *, line_number: int) -> None:
    if key in mapping:
        raise RuntimeVaultRunnerError(f"duplicate manifest key {key!r} at line {line_number}")
    mapping[key] = value



def _parse_scalar(value: str) -> Any:
    if value.startswith(("'", '"')) and value.endswith(("'", '"')) and len(value) >= 2:
        return value[1:-1]
    lowered = value.lower()
    if lowered in {"true", "yes", "on"}:
        return True
    if lowered in {"false", "no", "off"}:
        return False
    if lowered in {"null", "none", "~"}:
        return None
    if value.startswith("{") or value.startswith("["):
        return json.loads(value)
    if re.fullmatch(r"-?(?:0|[1-9][0-9]*)", value):
        return int(value)
    if re.fullmatch(r"-?(?:0|[1-9][0-9]*)\.[0-9]+", value):
        return float(value)
    return value
