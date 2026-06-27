from __future__ import annotations

import asyncio
import logging
import os
from dataclasses import dataclass, field
from inspect import isawaitable
from typing import Any, Callable

import redis.asyncio as redis

from wm_runtime_vault.manifest import RuntimeVaultManifestBinding, RuntimeVaultRunnerError, load_runtime_vault_manifest
from wm_runtime_vault.master_key import INHERITED_FDS_ENV, RuntimeVaultMasterKeySourceError, load_master_key
from wm_runtime_vault.models import RuntimeVaultCryptoError, RuntimeVaultError, RuntimeVaultNotFoundError, RuntimeVaultResolvedSecret
from wm_runtime_vault.store import RuntimeVaultStore

RedisClientFactory = Callable[[str], Any]

_RUNNER_LOGGER = logging.getLogger("wm_runtime_vault.audit")


@dataclass(frozen=True)
class RuntimeVaultPreparedCommand:
    argv: list[str]
    env: dict[str, str] = field(repr=False)
    resolved: list[RuntimeVaultResolvedSecret] = field(repr=False)


async def prepare_runtime_vault_command(
    *,
    redis_url: str,
    redis_key_prefix: str,
    manifest_path: str,
    argv: list[str],
    master_key_file: str | None = None,
    master_key_fd: int | None = None,
    base_env: dict[str, str] | None = None,
    redis_client_factory: RedisClientFactory | None = None,
) -> RuntimeVaultPreparedCommand:
    if not argv:
        raise RuntimeVaultRunnerError("target command is required")
    manifest = load_runtime_vault_manifest(manifest_path)
    try:
        master_key = load_master_key(master_key_file=master_key_file, master_key_fd=master_key_fd)
    except RuntimeVaultMasterKeySourceError as exc:
        raise RuntimeVaultRunnerError(str(exc)) from exc
    redis_factory = redis_client_factory or (lambda url: redis.from_url(url, decode_responses=True))
    try:
        redis_client = redis_factory(redis_url)
    except Exception as exc:
        raise RuntimeVaultRunnerError("failed to initialize runtime vault redis client") from exc
    primary_error: BaseException | None = None
    try:
        store = RuntimeVaultStore(redis_client, key_prefix=redis_key_prefix, master_key=master_key)
        env = _child_env(base_env)
        resolved: list[RuntimeVaultResolvedSecret] = []
        injected_env_vars: list[str] = []
        for binding in manifest.bindings:
            try:
                secret = await _resolve_binding(store, binding)
            except Exception as exc:
                _log_runner_event(
                    "runtime_vault_runner_resolution_failure",
                    level=logging.ERROR,
                    runtime_vault_env_var=binding.env_var,
                    runtime_vault_path=binding.path,
                    runtime_vault_version=binding.version or "active",
                    runtime_vault_error=str(exc),
                )
                if isinstance(exc, (RuntimeVaultNotFoundError, RuntimeVaultCryptoError, RuntimeVaultError, RuntimeVaultRunnerError)):
                    raise RuntimeVaultRunnerError(str(exc)) from exc
                raise RuntimeVaultRunnerError("runtime vault redis operation failed") from exc
            if secret is None:
                env.pop(binding.env_var, None)
                continue
            env[binding.env_var] = secret.value
            resolved.append(secret)
            injected_env_vars.append(binding.env_var)
        _log_runner_event(
            "runtime_vault_runner_inject_success",
            level=logging.INFO,
            runtime_vault_command=argv[0],
            runtime_vault_secret_count=len(resolved),
            runtime_vault_env_vars=tuple(injected_env_vars),
        )
        return RuntimeVaultPreparedCommand(argv=list(argv), env=env, resolved=resolved)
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
    redis_url: str,
    redis_key_prefix: str,
    manifest_path: str,
    argv: list[str],
    master_key_file: str | None = None,
    master_key_fd: int | None = None,
    base_env: dict[str, str] | None = None,
    redis_client_factory: RedisClientFactory | None = None,
) -> None:
    prepared = asyncio.run(
        prepare_runtime_vault_command(
            redis_url=redis_url,
            redis_key_prefix=redis_key_prefix,
            manifest_path=manifest_path,
            argv=argv,
            master_key_file=master_key_file,
            master_key_fd=master_key_fd,
            base_env=base_env,
            redis_client_factory=redis_client_factory,
        )
    )
    exec_prepared_runtime_vault_command(prepared)


async def _resolve_binding(
    store: RuntimeVaultStore,
    binding: RuntimeVaultManifestBinding,
) -> RuntimeVaultResolvedSecret | None:
    try:
        if binding.uses_active:
            return await store.read_latest(binding.path)
        return await store.read_version(binding.path, binding.version)
    except RuntimeVaultNotFoundError:
        if binding.required:
            raise
        return None


def _child_env(base_env: dict[str, str] | None) -> dict[str, str]:
    env = dict(os.environ if base_env is None else base_env)
    env.pop(INHERITED_FDS_ENV, None)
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
