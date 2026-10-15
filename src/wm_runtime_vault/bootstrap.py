from __future__ import annotations

import asyncio
import logging
import os
import time
from dataclasses import dataclass, field
from inspect import isawaitable
from typing import Any

from wm_runtime_vault.manifest import RuntimeVaultManifestBinding, RuntimeVaultRunnerError, load_runtime_vault_manifest
from wm_runtime_vault.master_key import INHERITED_FDS_ENV, RuntimeVaultMasterKeySourceError, load_master_key
from wm_runtime_vault.models import (
    RuntimeVaultCryptoError,
    RuntimeVaultError,
    RuntimeVaultNotFoundError,
    RuntimeVaultPermissionError,
    RuntimeVaultResolvedSecret,
)
from wm_runtime_vault.redis_client import (
    REDIS_URL_ENV,
    RedisClientFactory,
    RuntimeVaultRedisMasterError,
    RuntimeVaultRedisNoMasterError,
    RuntimeVaultRedisUrlError,
    open_vault_redis_client,
)
from wm_runtime_vault.store import RuntimeVaultStore

_RUNNER_LOGGER = logging.getLogger("wm_runtime_vault.audit")
RUNNER_PROVENANCE_ENV = "WM_RUNTIME_VAULT_RUNNER_PROVENANCE"
GATEWAY_BOOTSTRAP_PRINCIPAL_ENV = "WM_RUNTIME_VAULT_GATEWAY_BOOTSTRAP_REDIS_PRINCIPAL"
BATCH_BOOTSTRAP_PRINCIPAL_ENV = "WM_RUNTIME_VAULT_BATCH_BOOTSTRAP_REDIS_PRINCIPAL"
RUNNER_PROVENANCE_TO_PRINCIPAL_ENV = {
    "gateway_bootstrap": GATEWAY_BOOTSTRAP_PRINCIPAL_ENV,
    "batch_bootstrap": BATCH_BOOTSTRAP_PRINCIPAL_ENV,
}
RUNNER_CONTROL_ENV_VARS = frozenset(
    {
        INHERITED_FDS_ENV,
        RUNNER_PROVENANCE_ENV,
        GATEWAY_BOOTSTRAP_PRINCIPAL_ENV,
        BATCH_BOOTSTRAP_PRINCIPAL_ENV,
        # The vault's own Redis URL carries its password — never hand it to the
        # exec'd child, which only receives manifest-resolved secrets.
        REDIS_URL_ENV,
    }
)

# A probe pass that finds no master is tried again, briefly (kv#81). Measured on the
# 1-minute sinks over 2026-10-01..10: 17 runs died in this bootstrap before reading the
# vault (their stderr sizes fit this step's no-master message; the text itself was not
# kept), and the jobs caught up within two minutes, so the condition clears on its own —
# but a once-a-day job's next tick is 24 hours away. Only "no master" is retried
# (RuntimeVaultRedisNoMasterError); two masters fail at once. A pass that selects a master
# returns immediately, so the normal path never waits.
#
# ATTEMPTS counts passes, the first included. The DELAY sits between passes and equals the
# default per-candidate probe timeout. No pass starts once the BUDGET would be overrun by
# the delay before it, so the wall time is at most BUDGET plus one pass (candidates x probe
# timeout): 16s at the defaults with every candidate timing out, and well inside a
# 1-minute sink's tick. The budget is what stops a raised probe timeout from multiplying.
REDIS_MASTER_RESOLUTION_ATTEMPTS = 3
REDIS_MASTER_RETRY_DELAY_SECONDS = 2.0
REDIS_MASTER_RESOLUTION_BUDGET_SECONDS = 15.0


# Sentinel for "the key was not in the child env", so a removal can tell "took it
# away" from "there was nothing to take". None would be ambiguous — an env value is
# always a str, but a default of None reads as a legitimate miss either way.
_ABSENT = object()


@dataclass(frozen=True)
class RuntimeVaultPreparedCommand:
    argv: list[str]
    env: dict[str, str] = field(repr=False)
    resolved: list[RuntimeVaultResolvedSecret] = field(repr=False)


@dataclass(frozen=True)
class RuntimeVaultRunnerIdentity:
    provenance: str
    expected_principal: str


def _classify_resolution_error(exc: BaseException) -> str:
    if isinstance(exc, RuntimeVaultPermissionError):
        return "permission_denied"
    if isinstance(exc, RuntimeVaultNotFoundError):
        return "not_found"
    if isinstance(exc, RuntimeVaultCryptoError):
        return "decrypt_failed"
    if isinstance(exc, (RuntimeVaultError, RuntimeVaultRunnerError)):
        return "vault_error"
    return "redis_error"


async def prepare_runtime_vault_command(
    *,
    redis_url: str | list[str],
    redis_key_prefix: str,
    manifest_path: str,
    argv: list[str],
    master_key_file: str | None = None,
    master_key_fd: int | None = None,
    allow_dev_key: bool = False,
    base_env: dict[str, str] | None = None,
    redis_client_factory: RedisClientFactory | None = None,
    env: str | None = None,
    service: str | None = None,
    allow_env_fallback: bool = False,
) -> RuntimeVaultPreparedCommand:
    if not argv:
        raise RuntimeVaultRunnerError("target command is required")
    runner_env = _runner_environment(base_env)
    runner_identity = _load_runner_identity(runner_env)
    try:
        redis_client = await _open_runner_redis_client(
            redis_url,
            redis_client_factory=redis_client_factory,
        )
    # These two are written never to quote a candidate (masked, or by position only), so
    # their text is the reason; any other construction failure keeps the fixed text.
    except (RuntimeVaultRedisMasterError, RuntimeVaultRedisUrlError) as exc:
        raise RuntimeVaultRunnerError(str(exc)) from exc
    except Exception as exc:
        raise RuntimeVaultRunnerError("failed to initialize runtime vault redis client") from exc
    primary_error: BaseException | None = None
    try:
        actual_principal = await _verify_runner_principal(redis_client, runner_identity)
        manifest = load_runtime_vault_manifest(manifest_path, env=env, service=service)
        try:
            master_key = load_master_key(
                master_key_file=master_key_file,
                master_key_fd=master_key_fd,
                allow_dev_key=allow_dev_key,
            )
        except RuntimeVaultMasterKeySourceError as exc:
            raise RuntimeVaultRunnerError(str(exc)) from exc
        # Thread the runner's identity into the store so read_access audit events carry
        # "who read it" (provenance = gateway_bootstrap/batch_bootstrap, principal = ACL
        # WHOAMI). The admin CLI leaves both None (RuntimeVaultStore defaults).
        store = RuntimeVaultStore(
            redis_client,
            key_prefix=redis_key_prefix,
            master_key=master_key,
            provenance=runner_identity.provenance,
            principal=actual_principal,
        )
        child_env = _child_env(runner_env)
        resolved: list[RuntimeVaultResolvedSecret] = []
        injected_env_vars: list[str] = []
        removed_env_vars: list[str] = []
        def drop_from_child(env_var: str) -> None:
            """Remove an inherited variable and record what was actually taken away.

            Recording the pop's outcome rather than the intent matters: a removal
            aimed at a misspelled name must not appear in the audit trail as a
            removal that happened, or a typo reads as a credential successfully
            withheld while the real one is still in the child.
            """
            if child_env.pop(env_var, _ABSENT) is not _ABSENT:
                removed_env_vars.append(env_var)

        for binding in manifest.bindings:
            if not binding.secret:
                if binding.default is None:
                    # `remove: true` parses to exactly this shape (secret=False,
                    # default=None, required=False), so one branch serves both it and
                    # a programmatically built binding of the same shape. Keeping a
                    # second branch for the manifest keyword would be two ways to
                    # express one concept, free to drift apart.
                    if binding.required:
                        raise RuntimeVaultRunnerError(
                            f"manifest binding for {binding.env_var} requires a default when secret is false"
                        )
                    # Idempotent by contract: declaring a variable the runner never
                    # held is not an error — it simply removes nothing, and says so.
                    drop_from_child(binding.env_var)
                    continue
                child_env[binding.env_var] = binding.default
                injected_env_vars.append(binding.env_var)
                continue
            try:
                secret = await _resolve_binding(store, binding)
            except Exception as exc:
                error_kind = _classify_resolution_error(exc)
                _log_runner_event(
                    "runtime_vault_runner_resolution_failure",
                    level=logging.ERROR,
                    runtime_vault_env_var=binding.env_var,
                    runtime_vault_path=binding.path,
                    runtime_vault_version=binding.version or "active",
                    runtime_vault_runner_principal=actual_principal,
                    runtime_vault_runner_provenance=runner_identity.provenance,
                    runtime_vault_error=str(exc),
                    runtime_vault_error_kind=error_kind,
                )
                if error_kind != "redis_error":
                    raise RuntimeVaultRunnerError(str(exc)) from exc
                raise RuntimeVaultRunnerError("runtime vault redis operation failed") from exc
            if secret is None:
                if allow_env_fallback and not binding.required:
                    fallback_value = child_env.get(binding.env_var)
                    if fallback_value:
                        child_env[binding.env_var] = fallback_value
                        injected_env_vars.append(binding.env_var)
                        _log_runner_event(
                            "runtime_vault_env_fallback_used",
                            level=logging.INFO,
                            runtime_vault_env_var=binding.env_var,
                            runtime_vault_runner_principal=actual_principal,
                            runtime_vault_runner_provenance=runner_identity.provenance,
                        )
                        continue
                # An optional secret that did not resolve also takes the inherited
                # value away, so it belongs in the same audit list — otherwise
                # runtime_vault_removed_env_vars is not the set of variables that
                # disappeared, only the subset a manifest asked for by name.
                drop_from_child(binding.env_var)
                continue
            child_env[binding.env_var] = secret.value
            resolved.append(secret)
            injected_env_vars.append(binding.env_var)
        _log_runner_event(
            "runtime_vault_runner_inject_success",
            level=logging.INFO,
            runtime_vault_command=argv[0],
            runtime_vault_secret_count=len(resolved),
            runtime_vault_env_vars=tuple(injected_env_vars),
            runtime_vault_removed_env_vars=tuple(removed_env_vars),
            runtime_vault_runner_principal=actual_principal,
            runtime_vault_runner_provenance=runner_identity.provenance,
        )
        return RuntimeVaultPreparedCommand(argv=list(argv), env=child_env, resolved=resolved)
    except BaseException as exc:
        primary_error = exc
        raise
    finally:
        try:
            close_result = redis_client.aclose()
            if isawaitable(close_result):
                await close_result
        except Exception as close_exc:
            if primary_error is None:
                raise
            _log_runner_event(
                "runtime_vault_runner_close_failure",
                level=logging.WARNING,
                runtime_vault_error=str(close_exc),
            )



def exec_prepared_runtime_vault_command(prepared: RuntimeVaultPreparedCommand) -> None:
    os.execvpe(prepared.argv[0], prepared.argv, prepared.env)



def run_runtime_vault_command(
    *,
    redis_url: str | list[str],
    redis_key_prefix: str,
    manifest_path: str,
    argv: list[str],
    master_key_file: str | None = None,
    master_key_fd: int | None = None,
    allow_dev_key: bool = False,
    base_env: dict[str, str] | None = None,
    redis_client_factory: RedisClientFactory | None = None,
    env: str | None = None,
    service: str | None = None,
    allow_env_fallback: bool = False,
) -> None:
    prepared = asyncio.run(
        prepare_runtime_vault_command(
            redis_url=redis_url,
            redis_key_prefix=redis_key_prefix,
            manifest_path=manifest_path,
            argv=argv,
            master_key_file=master_key_file,
            master_key_fd=master_key_fd,
            allow_dev_key=allow_dev_key,
            base_env=base_env,
            redis_client_factory=redis_client_factory,
            env=env,
            service=service,
            allow_env_fallback=allow_env_fallback,
        )
    )
    exec_prepared_runtime_vault_command(prepared)


async def _open_runner_redis_client(
    redis_url: str | list[str],
    *,
    redis_client_factory: RedisClientFactory | None,
) -> Any:
    """Select the master, giving a pass that found none a bounded number of retries.

    Runner-only: the admin CLI and the admin app call open_vault_redis_client directly, and
    the app does so per request under a lock, where a multi-second wait would stall every
    request behind it.
    """
    started = time.monotonic()
    attempt = 1
    while True:
        try:
            return await open_vault_redis_client(
                redis_url, redis_client_factory=redis_client_factory
            )
        except RuntimeVaultRedisNoMasterError as exc:
            elapsed = time.monotonic() - started
            if (
                attempt >= REDIS_MASTER_RESOLUTION_ATTEMPTS
                or elapsed + REDIS_MASTER_RETRY_DELAY_SECONDS
                > REDIS_MASTER_RESOLUTION_BUDGET_SECONDS
            ):
                raise RuntimeVaultRedisNoMasterError(
                    f"{exc}; gave up after {attempt} attempt(s) in {elapsed:.1f}s"
                ) from exc
            _log_runner_event(
                "runtime_vault_runner_redis_master_retry",
                level=logging.WARNING,
                runtime_vault_attempt=attempt,
                runtime_vault_max_attempts=REDIS_MASTER_RESOLUTION_ATTEMPTS,
                runtime_vault_retry_delay_seconds=REDIS_MASTER_RETRY_DELAY_SECONDS,
                runtime_vault_error=str(exc),
            )
            await asyncio.sleep(REDIS_MASTER_RETRY_DELAY_SECONDS)
            attempt += 1


async def _resolve_binding(
    store: RuntimeVaultStore,
    binding: RuntimeVaultManifestBinding,
) -> RuntimeVaultResolvedSecret | None:
    if binding.path is None:
        if binding.required:
            raise RuntimeVaultRunnerError(f"manifest binding for {binding.env_var} requires a path")
        return None
    try:
        if binding.version is None:
            return await store.read_latest(binding.path)
        return await store.read_version(binding.path, binding.version)
    except RuntimeVaultNotFoundError:
        if binding.required:
            raise
        return None


def _child_env(base_env: dict[str, str] | None) -> dict[str, str]:
    env = _runner_environment(base_env)
    for env_var in RUNNER_CONTROL_ENV_VARS:
        env.pop(env_var, None)
    return env


def _log_runner_event(event: str, *, level: int, **extra: object) -> None:
    _RUNNER_LOGGER.log(
        level,
        event,
        extra={
            "runtime_vault_event": event,
            **extra,
        },
    )


def _runner_environment(base_env: dict[str, str] | None) -> dict[str, str]:
    return dict(os.environ if base_env is None else base_env)


def _load_runner_identity(base_env: dict[str, str]) -> RuntimeVaultRunnerIdentity:
    provenance = base_env.get(RUNNER_PROVENANCE_ENV, "").strip()
    if not provenance:
        raise RuntimeVaultRunnerError(f"{RUNNER_PROVENANCE_ENV} is required")
    principal_env_var = RUNNER_PROVENANCE_TO_PRINCIPAL_ENV.get(provenance)
    if principal_env_var is None:
        allowed = ", ".join(RUNNER_PROVENANCE_TO_PRINCIPAL_ENV)
        raise RuntimeVaultRunnerError(
            f"{RUNNER_PROVENANCE_ENV} must be one of: {allowed}"
        )
    expected_principal = base_env.get(principal_env_var, "").strip()
    if not expected_principal:
        raise RuntimeVaultRunnerError(
            f"{principal_env_var} is required for {provenance} provenance"
        )
    return RuntimeVaultRunnerIdentity(
        provenance=provenance,
        expected_principal=expected_principal,
    )


async def _verify_runner_principal(
    redis_client: Any,
    runner_identity: RuntimeVaultRunnerIdentity,
) -> str:
    acl_whoami = getattr(redis_client, "acl_whoami", None)
    if not callable(acl_whoami):
        raise RuntimeVaultRunnerError("runtime vault redis client must support ACL WHOAMI")
    try:
        actual_principal = await acl_whoami()
    except Exception as exc:
        raise RuntimeVaultRunnerError("runtime vault runner principal verification failed") from exc
    normalized_principal = _normalize_principal(actual_principal)
    if normalized_principal != runner_identity.expected_principal:
        raise RuntimeVaultRunnerError(
            "runtime vault runner principal mismatch for "
            f"{runner_identity.provenance}: expected {runner_identity.expected_principal}, "
            f"got {normalized_principal or '<empty>'}"
        )
    return normalized_principal


def _normalize_principal(value: Any) -> str:
    if isinstance(value, bytes):
        return value.decode("utf-8").strip()
    return str(value).strip()
