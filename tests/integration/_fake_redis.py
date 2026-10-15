from __future__ import annotations

import hashlib
import json
from collections import defaultdict
from dataclasses import dataclass, field
from inspect import isawaitable
from typing import Any, Callable
from urllib.parse import quote, unquote

from redis.exceptions import NoScriptError

from wm_runtime_vault.bootstrap import (
    BATCH_BOOTSTRAP_PRINCIPAL_ENV,
    GATEWAY_BOOTSTRAP_PRINCIPAL_ENV,
    RUNNER_PROVENANCE_ENV,
)
from wm_runtime_vault.store import (
    ACTIVATE_VERSION_LUA_SHA,
    DEACTIVATE_SECRET_LUA_SHA,
    DELETE_SECRET_LUA_SHA,
    WRITE_VERSION_LUA_SHA,
)

DEFAULT_GATEWAY_PRINCIPAL = "rv_gateway"
DEFAULT_BATCH_PRINCIPAL = "rv_batch"


@dataclass
class SharedRedisState:
    hashes: dict[str, dict[str, str]] = field(default_factory=lambda: defaultdict(dict))
    sets: dict[str, set[str]] = field(default_factory=lambda: defaultdict(set))


class FakeRedis:
    def __init__(
        self,
        state: SharedRedisState | None = None,
        *,
        readable_prefixes: tuple[str, ...] | None = None,
        writable_prefixes: tuple[str, ...] | None = None,
        readable_global_keys: bool | None = None,
        writable_global_keys: bool | None = None,
        fail_key_predicate: Callable[[str, str], bool] | None = None,
        before_op_hook: Callable[[str, str], Any] | None = None,
        username: str = DEFAULT_GATEWAY_PRINCIPAL,
        role: str = "master",
    ) -> None:
        self.state = state or SharedRedisState()
        self.role_name = role
        self.closed = False
        self.readable_prefixes = readable_prefixes
        self.writable_prefixes = writable_prefixes
        # Global runtime-vault keys (the :paths enumeration set and, per #12, a
        # future prefix index) live outside :runtime_vault:secret:, so in real
        # Redis only admin/auditor grants (~{prefix}:runtime_vault:*) reach them;
        # a per-service runtime-read grant (~...:runtime_vault:secret:{scope}*)
        # cannot. Default to mirror that: an unrestricted principal (no read
        # scope) keeps global read, any principal that can write at all keeps
        # global write, and a scoped read-only principal (rv_gateway/rv_batch)
        # is denied both. Callers can override to model admin/auditor explicitly.
        self.readable_global_keys = (
            readable_prefixes is None
            if readable_global_keys is None
            else readable_global_keys
        )
        self.writable_global_keys = (
            (writable_prefixes is None or bool(writable_prefixes))
            if writable_global_keys is None
            else writable_global_keys
        )
        self.fail_key_predicate = fail_key_predicate
        self.before_op_hook = before_op_hook
        self.username = username
        self.loaded_scripts: dict[str, str] = {}
        self.command_log: list[tuple[str, ...]] = []

    @property
    def hashes(self) -> dict[str, dict[str, str]]:
        return self.state.hashes

    @property
    def sets(self) -> dict[str, set[str]]:
        return self.state.sets

    async def exists(self, key: str) -> int:
        await self._check("read", key)
        return int(key in self.state.hashes)

    async def hset(self, key: str, mapping: dict[str, str]) -> int:
        await self._check("write", key)
        self.state.hashes[key].update(mapping)
        return len(mapping)

    async def hgetall(self, key: str) -> dict[str, str]:
        await self._check("read", key)
        return dict(self.state.hashes.get(key, {}))

    async def sadd(self, key: str, *values: str) -> int:
        await self._check("write", key)
        self.state.sets[key].update(values)
        return len(values)

    async def smembers(self, key: str) -> set[str]:
        await self._check("read", key)
        return set(self.state.sets.get(key, set()))

    async def srem(self, key: str, *values: str) -> int:
        await self._check("write", key)
        bucket = self.state.sets.get(key)
        if bucket is None:
            return 0
        removed = 0
        for value in values:
            if value in bucket:
                bucket.remove(value)
                removed += 1
        if not bucket:
            self.state.sets.pop(key, None)
        return removed

    async def delete(self, *keys: str) -> int:
        removed = 0
        for key in keys:
            await self._check("write", key)
            if key in self.state.hashes:
                self.state.hashes.pop(key, None)
                removed += 1
            if key in self.state.sets:
                self.state.sets.pop(key, None)
                removed += 1
        return removed

    async def hsetnx(self, key: str, field: str, value: str) -> int:
        await self._check("write", key)
        bucket = self.state.hashes[key]
        if field in bucket:
            return 0
        bucket[field] = value
        return 1

    async def script_load(self, script: str) -> str:
        sha = hashlib.sha1(script.encode("utf-8"), usedforsecurity=False).hexdigest()
        self.loaded_scripts[sha] = script
        self.command_log.append(("script_load", sha))
        return sha

    async def evalsha(self, sha: str, numkeys: int, *keys_and_args: str) -> Any:
        if sha not in self.loaded_scripts:
            raise NoScriptError()
        self.command_log.append(("evalsha", sha))
        keys = list(keys_and_args[:numkeys])
        args = list(keys_and_args[numkeys:])
        if sha == WRITE_VERSION_LUA_SHA:
            return await self._eval_write_version(keys, args)
        if sha == ACTIVATE_VERSION_LUA_SHA:
            return await self._eval_activate_version(keys, args)
        if sha == DEACTIVATE_SECRET_LUA_SHA:
            return await self._eval_deactivate_secret(keys, args)
        if sha == DELETE_SECRET_LUA_SHA:
            return await self._eval_delete_secret(keys, args)
        raise RuntimeError(f"unexpected script sha {sha}")

    async def acl_whoami(self) -> str:
        self.command_log.append(("acl_whoami", self.username))
        return self.username

    async def role(self) -> list[Any]:
        self.command_log.append(("role", self.role_name))
        return [self.role_name, 0, []]

    async def aclose(self) -> None:
        self.closed = True

    async def _check(self, mode: str, key: str) -> None:
        if self.before_op_hook is not None:
            hook_result = self.before_op_hook(mode, key)
            if isawaitable(hook_result):
                await hook_result
        if self.fail_key_predicate is not None and self.fail_key_predicate(mode, key):
            raise RuntimeError(f"redis failure for {key}")
        path = _extract_runtime_vault_path(key)
        if path is None:
            if _is_runtime_vault_global_key(key):
                allowed = (
                    self.readable_global_keys if mode == "read" else self.writable_global_keys
                )
                if not allowed:
                    raise PermissionError(f"acl denied for {key}")
            return
        prefixes = self.readable_prefixes if mode == "read" else self.writable_prefixes
        if prefixes is None:
            return
        if not any(path == prefix or path.startswith(f"{prefix.rstrip('/')}/") for prefix in prefixes):
            raise PermissionError(f"acl denied for {key}")

    async def _eval_write_version(self, keys: list[str], args: list[str]) -> int | list[Any]:
        version_key, path_versions_key, path_key, all_paths_key, activation_key = keys
        path, version, key_id, created_at, env, service, secret_name, activated_at, activated_by, envelope, activate = args
        await self._check("write", version_key)
        if version_key in self.state.hashes:
            return 0
        self.state.hashes[version_key] = {
            "path": path,
            "version": version,
            "key_id": key_id,
            "created_at": created_at,
            "env": env,
            "service": service,
            "secret_name": secret_name,
            "activated_at": activated_at,
            "activated_by": activated_by,
            "envelope": envelope,
        }
        await self._check("write", path_versions_key)
        self.state.sets[path_versions_key].add(version)
        await self._check("write", path_key)
        self.state.hashes[path_key].update(
            {
                "path": path,
                "env": env,
                "service": service,
                "secret_name": secret_name,
                "created_at": created_at,
                "updated_at": created_at,
            }
        )
        await self._check("write", all_paths_key)
        self.state.sets[all_paths_key].add(path)
        prior_active_version = ""
        if activate == "1":
            await self._check("write", activation_key)
            # No await between this read and the update below, so a racing coroutine cannot
            # move the pointer in between — the script's atomicity, as far as the fake has it.
            prior_active_version = self.state.hashes.get(activation_key, {}).get("version", "")
            self.state.hashes[activation_key].update(
                {
                    "path": path,
                    "version": version,
                    "activated_at": activated_at,
                    "activated_by": activated_by,
                    "env": env,
                    "service": service,
                    "secret_name": secret_name,
                }
            )
        return [1, prior_active_version]

    async def _eval_activate_version(self, keys: list[str], args: list[str]) -> int | list[Any]:
        version_key, activation_key = keys
        activated_at, activated_by = args
        await self._check("write", version_key)
        bucket = self.state.hashes.get(version_key)
        if not bucket:
            return 0
        prior_active_version = self.state.hashes.get(activation_key, {}).get("version", "")
        bucket.update({"activated_at": activated_at, "activated_by": activated_by})
        await self._check("write", activation_key)
        self.state.hashes[activation_key].update(
            {
                "path": bucket["path"],
                "version": bucket["version"],
                "activated_at": activated_at,
                "activated_by": activated_by,
                "env": bucket["env"],
                "service": bucket["service"],
                "secret_name": bucket["secret_name"],
            }
        )
        return [1, prior_active_version]

    async def _eval_deactivate_secret(self, keys: list[str], args: list[str]) -> int | list[Any]:
        (activation_key,) = keys
        await self._check("write", activation_key)
        if activation_key not in self.state.hashes:
            return 0
        prior_active_version = self.state.hashes.pop(activation_key).get("version", "")
        return [1, prior_active_version]

    async def _eval_delete_secret(self, keys: list[str], args: list[str]) -> int | list[Any]:
        path_versions_key, path_key, activation_key, all_paths_key = keys
        version_key_prefix, path = args
        versions = sorted(self.state.sets.get(path_versions_key, set()))
        active_version = self.state.hashes.get(activation_key, {}).get("version", "")
        bucket = self.state.sets.get(all_paths_key)
        path_in_index = bucket is not None and path in bucket
        if (
            not versions
            and path_key not in self.state.hashes
            and activation_key not in self.state.hashes
            and not path_in_index
        ):
            return 0
        for version in versions:
            version_key = f"{version_key_prefix}{quote(version, safe='')}"
            await self._check("write", version_key)
            self.state.hashes.pop(version_key, None)
        await self._check("write", path_versions_key)
        self.state.sets.pop(path_versions_key, None)
        await self._check("write", path_key)
        self.state.hashes.pop(path_key, None)
        await self._check("write", activation_key)
        self.state.hashes.pop(activation_key, None)
        await self._check("write", all_paths_key)
        bucket = self.state.sets.get(all_paths_key)
        if bucket is not None and path in bucket:
            bucket.remove(path)
            if not bucket:
                self.state.sets.pop(all_paths_key, None)
        return [1, active_version, *versions]



def _extract_runtime_vault_path(key: str) -> str | None:
    marker = ":runtime_vault:secret:"
    if marker not in key:
        return None
    encoded = key.split(marker, 1)[1].split(":", 1)[0]
    return unquote(encoded)


def _is_runtime_vault_global_key(key: str) -> bool:
    # Global runtime-vault keys sit directly under the :runtime_vault: namespace
    # but outside :runtime_vault:secret: — today the :paths enumeration set and,
    # per #12, any future prefix index. Real admin/auditor grants
    # (~{prefix}:runtime_vault:*) cover these; per-service :secret: grants do not,
    # so scoped principals must not be able to enumerate other services here.
    return ":runtime_vault:" in key and ":runtime_vault:secret:" not in key



def tamper_envelope_service(redis: FakeRedis, version_key: str, service: str) -> None:
    envelope = json.loads(redis.state.hashes[version_key]["envelope"])
    envelope["aad"]["service"] = service
    redis.state.hashes[version_key]["envelope"] = json.dumps(envelope, sort_keys=True, separators=(",", ":"))


def runner_env(
    *,
    provenance: str = "gateway_bootstrap",
    gateway_principal: str = DEFAULT_GATEWAY_PRINCIPAL,
    batch_principal: str = DEFAULT_BATCH_PRINCIPAL,
    extra: dict[str, str] | None = None,
) -> dict[str, str]:
    env = {
        RUNNER_PROVENANCE_ENV: provenance,
        GATEWAY_BOOTSTRAP_PRINCIPAL_ENV: gateway_principal,
        BATCH_BOOTSTRAP_PRINCIPAL_ENV: batch_principal,
    }
    if extra:
        env.update(extra)
    return env
