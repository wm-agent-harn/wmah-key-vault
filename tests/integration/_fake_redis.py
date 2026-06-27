from __future__ import annotations

import json
from collections import defaultdict
from dataclasses import dataclass, field
from inspect import isawaitable
from typing import Any, Callable
from urllib.parse import unquote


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
        fail_key_predicate: Callable[[str, str], bool] | None = None,
        before_op_hook: Callable[[str, str], Any] | None = None,
    ) -> None:
        self.state = state or SharedRedisState()
        self.readable_prefixes = readable_prefixes
        self.writable_prefixes = writable_prefixes
        self.fail_key_predicate = fail_key_predicate
        self.before_op_hook = before_op_hook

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

    async def aclose(self) -> None:
        return None

    async def _check(self, mode: str, key: str) -> None:
        if self.before_op_hook is not None:
            hook_result = self.before_op_hook(mode, key)
            if isawaitable(hook_result):
                await hook_result
        if self.fail_key_predicate is not None and self.fail_key_predicate(mode, key):
            raise RuntimeError(f"redis failure for {key}")
        path = _extract_runtime_vault_path(key)
        if path is None:
            return
        prefixes = self.readable_prefixes if mode == "read" else self.writable_prefixes
        if prefixes is None:
            return
        if not any(path == prefix or path.startswith(f"{prefix.rstrip('/')}/") for prefix in prefixes):
            raise PermissionError(f"acl denied for {key}")



def _extract_runtime_vault_path(key: str) -> str | None:
    marker = ":runtime_vault:secret:"
    if marker not in key:
        return None
    encoded = key.split(marker, 1)[1].split(":", 1)[0]
    return unquote(encoded)



def tamper_envelope_service(redis: FakeRedis, version_key: str, service: str) -> None:
    envelope = json.loads(redis.state.hashes[version_key]["envelope"])
    envelope["aad"]["service"] = service
    redis.state.hashes[version_key]["envelope"] = json.dumps(envelope, sort_keys=True, separators=(",", ":"))
