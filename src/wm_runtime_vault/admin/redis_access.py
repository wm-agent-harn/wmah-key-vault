"""The admin app's Redis client: one held connection, re-confirmed as master per request.

The CLIs select a master once, at start, and exit. This process lives for days, so a
failover can leave its held client on a node that has become a replica — and keyless
reads still succeed there. Waiting for a READONLY error would hide the failover until a
write or a reveal failed, while every read in between was served by the replica with its
audit event silently dropped. So every request asks ROLE first, and anything but a
confirmed master sends the selection back through open_vault_redis_client.
"""

from __future__ import annotations

import asyncio
import logging
from inspect import isawaitable
from typing import Any

from wm_runtime_vault.admin._log import log_event
from wm_runtime_vault.redis_client import (
    DEFAULT_REDIS_PROBE_TIMEOUT_SECONDS,
    RedisClientFactory,
    RuntimeVaultRedisMasterError,
    open_vault_redis_client,
)

_ROLE_MASTER = "master"


class VaultRedis:
    def __init__(
        self,
        urls: tuple[str, ...],
        *,
        client_factory: RedisClientFactory | None = None,
    ) -> None:
        self._urls = list(urls)
        self._client_factory = client_factory
        self._client: Any = None
        self._lock = asyncio.Lock()

    async def master_client(self) -> Any:
        """The held client if it still reports master; otherwise a freshly selected one."""
        async with self._lock:
            if self._client is not None:
                if await _confirms_master(self._client):
                    return self._client
                log_event("vault_admin_redis_reselect", logging.WARNING)
                await self._discard()
            client = await open_vault_redis_client(
                self._urls, redis_client_factory=self._client_factory
            )
            # open_vault_redis_client lets a single candidate through when its role probe
            # fails, for CLI compatibility. A long-lived process serving reads cannot tell
            # "role unknown" from "replica", so here an unconfirmed master is refused.
            if not await _confirms_master(client):
                await _close(client)
                raise RuntimeVaultRedisMasterError(
                    "the selected Redis candidate did not confirm the master role"
                )
            self._client = client
            return client

    async def invalidate(self) -> None:
        """Drop the held client so the next request selects again (after a strict-audit failure)."""
        async with self._lock:
            await self._discard()

    async def aclose(self) -> None:
        async with self._lock:
            await self._discard()

    async def _discard(self) -> None:
        client, self._client = self._client, None
        if client is not None:
            await _close(client)


async def _confirms_master(client: Any) -> bool:
    try:
        reply = client.role()
        if isawaitable(reply):
            reply = await asyncio.wait_for(reply, timeout=DEFAULT_REDIS_PROBE_TIMEOUT_SECONDS)
    except Exception as exc:  # an unanswered ROLE is "not confirmed", which reselects
        log_event(
            "vault_admin_redis_role_probe_failure",
            logging.WARNING,
            error_class=type(exc).__name__,
        )
        return False
    if not isinstance(reply, (list, tuple)) or not reply:
        return False
    role = reply[0].decode("utf-8", "replace") if isinstance(reply[0], bytes) else str(reply[0])
    return role.strip().lower() == _ROLE_MASTER


async def _close(client: Any) -> None:
    aclose = getattr(client, "aclose", None)
    if aclose is None:
        return
    try:
        result = aclose()
        if isawaitable(result):
            await result
    except Exception as exc:  # closing a discarded client must not mask the reselection
        log_event(
            "vault_admin_redis_close_failure", logging.WARNING, error_class=type(exc).__name__
        )
