from __future__ import annotations

import contextlib
import hashlib
import json
import logging
from collections.abc import AsyncGenerator
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any
from urllib.parse import quote

from redis.exceptions import NoPermissionError, NoScriptError

from wm_runtime_vault.crypto import (
    DEFAULT_RUNTIME_VAULT_KEY_ID,
    LATEST_VERSION,
    decrypt_secret_value,
    encrypt_secret_value,
    validate_runtime_vault_master_key,
)
from wm_runtime_vault.models import (
    RuntimeVaultAad,
    RuntimeVaultActivation,
    RuntimeVaultAuditError,
    RuntimeVaultCryptoError,
    RuntimeVaultDeactivation,
    RuntimeVaultEnvelope,
    RuntimeVaultMasterKeyRequiredError,
    RuntimeVaultNoActiveVersionError,
    RuntimeVaultNotFoundError,
    RuntimeVaultPermissionError,
    RuntimeVaultResolvedSecret,
    RuntimeVaultSecretDeletion,
    RuntimeVaultSecretMetadata,
    RuntimeVaultSecretVersion,
    RuntimeVaultVersionConflictError,
)

_AUDIT_LOGGER = logging.getLogger("wm_runtime_vault.audit")

# Redis raises NoPermissionError on ACL denial; the in-repo fake models the same
# boundary with the builtin PermissionError. Treat both as an authorization denial.
_PERMISSION_DENIED_ERRORS = (PermissionError, NoPermissionError)


@dataclass(frozen=True)
class _RuntimeVaultDeleteScriptResult:
    deleted_versions: tuple[str, ...]
    active_version: str | None

WRITE_VERSION_LUA = """
if redis.call("EXISTS", KEYS[1]) == 1 then
  return 0
end
redis.call(
  "HSET",
  KEYS[1],
  "path", ARGV[1],
  "version", ARGV[2],
  "key_id", ARGV[3],
  "created_at", ARGV[4],
  "env", ARGV[5],
  "service", ARGV[6],
  "secret_name", ARGV[7],
  "activated_at", ARGV[8],
  "activated_by", ARGV[9],
  "envelope", ARGV[10]
)
redis.call("SADD", KEYS[2], ARGV[2])
redis.call(
  "HSET",
  KEYS[3],
  "path", ARGV[1],
  "env", ARGV[5],
  "service", ARGV[6],
  "secret_name", ARGV[7],
  "created_at", ARGV[4],
  "updated_at", ARGV[4]
)
redis.call("SADD", KEYS[4], ARGV[1])
local prior_active_version = ""
if ARGV[11] == "1" then
  prior_active_version = redis.call("HGET", KEYS[5], "version") or ""
  redis.call(
    "HSET",
    KEYS[5],
    "path", ARGV[1],
    "version", ARGV[2],
    "activated_at", ARGV[8],
    "activated_by", ARGV[9],
    "env", ARGV[5],
    "service", ARGV[6],
    "secret_name", ARGV[7]
  )
end
return {1, prior_active_version}
""".strip()
WRITE_VERSION_LUA_SHA = hashlib.sha1(
    WRITE_VERSION_LUA.encode("utf-8"),
    usedforsecurity=False,
).hexdigest()

ACTIVATE_VERSION_LUA = """
if redis.call("EXISTS", KEYS[1]) == 0 then
  return 0
end
local prior_active_version = redis.call("HGET", KEYS[2], "version") or ""
local path = redis.call("HGET", KEYS[1], "path")
local version = redis.call("HGET", KEYS[1], "version")
local env = redis.call("HGET", KEYS[1], "env")
local service = redis.call("HGET", KEYS[1], "service")
local secret_name = redis.call("HGET", KEYS[1], "secret_name")
redis.call(
  "HSET",
  KEYS[1],
  "activated_at", ARGV[1],
  "activated_by", ARGV[2]
)
redis.call(
  "HSET",
  KEYS[2],
  "path", path,
  "version", version,
  "activated_at", ARGV[1],
  "activated_by", ARGV[2],
  "env", env,
  "service", service,
  "secret_name", secret_name
)
return {1, prior_active_version}
""".strip()
ACTIVATE_VERSION_LUA_SHA = hashlib.sha1(
    ACTIVATE_VERSION_LUA.encode("utf-8"),
    usedforsecurity=False,
).hexdigest()

# Reading the pointer and deleting it are one script so that a concurrent activate cannot
# land between them: the version it returns is the one this DEL removed, never one that a
# racing activate had already replaced. Versions, envelopes and the path's meta are left as
# they are — the path ends up exactly where a write without activation leaves it.
DEACTIVATE_SECRET_LUA = """
if redis.call("EXISTS", KEYS[1]) == 0 then
  return 0
end
local prior_active_version = redis.call("HGET", KEYS[1], "version") or ""
redis.call("DEL", KEYS[1])
return {1, prior_active_version}
""".strip()
DEACTIVATE_SECRET_LUA_SHA = hashlib.sha1(
    DEACTIVATE_SECRET_LUA.encode("utf-8"),
    usedforsecurity=False,
).hexdigest()

DELETE_SECRET_LUA = """
local function urlencode(value)
  local encoded = {}
  for index = 1, #value do
    local byte = string.byte(value, index)
    if
      (byte >= 48 and byte <= 57) or
      (byte >= 65 and byte <= 90) or
      (byte >= 97 and byte <= 122) or
      byte == 45 or
      byte == 46 or
      byte == 95 or
      byte == 126
    then
      encoded[#encoded + 1] = string.char(byte)
    else
      encoded[#encoded + 1] = string.format("%%%02X", byte)
    end
  end
  return table.concat(encoded)
end

local versions = redis.call("SMEMBERS", KEYS[1])
table.sort(versions)
local path_exists = redis.call("EXISTS", KEYS[2]) == 1
local activation_exists = redis.call("EXISTS", KEYS[3]) == 1
local path_in_index = redis.call("SISMEMBER", KEYS[4], ARGV[2]) == 1
local active_version = ""
if activation_exists then
  active_version = redis.call("HGET", KEYS[3], "version") or ""
end
if
  #versions == 0 and
  not path_exists and
  not activation_exists and
  not path_in_index
then
  return 0
end
for _, version in ipairs(versions) do
  redis.call("DEL", ARGV[1] .. urlencode(version))
end
redis.call("DEL", KEYS[1], KEYS[2], KEYS[3])
redis.call("SREM", KEYS[4], ARGV[2])
local result = {1, active_version}
for _, version in ipairs(versions) do
  result[#result + 1] = version
end
return result
""".strip()
DELETE_SECRET_LUA_SHA = hashlib.sha1(
    DELETE_SECRET_LUA.encode("utf-8"),
    usedforsecurity=False,
).hexdigest()


def _log_audit_event(event: str, *, level: int, **extra: object) -> None:
    _AUDIT_LOGGER.log(
        level,
        event,
        extra={
            "runtime_vault_event": event,
            **extra,
        },
    )


def vault_audit_stream_key(key_prefix: str) -> str:
    """Redis Stream key for the durable audit feed (wmah-data sink source).

    Mirrors the gateway's usage_stream_key. This is NOT the runtime_vault secret
    namespace — audit stream entries carry metadata only, never envelopes or values.
    """
    return f"{key_prefix}:vault:audit:stream"


# Field names permitted in the durable audit stream — metadata ONLY, never a secret
# value/envelope/exception string. Enforced at runtime in _emit_audit_stream so a future
# call site cannot leak a secret through it: a field whose name is not in this set is
# dropped and its NAME (never its value) is logged. event_type/occurred_at are added
# directly, not through the caller-supplied fields, so they are not listed here.
_AUDIT_STREAM_ALLOWED_FIELDS = frozenset(
    {
        "provenance",
        "principal",
        "secret_path",
        "version",
        "key_id",
        "active_version",
        "prior_active_version",
        "actor",
        "outcome",
        "operation",
        "prefix",
        "path_count",
        "is_active_read",
        "deleted_version_count",
        "can_decrypt",
        # The operator's justification for a reveal (reveal_version) and nothing else.
        # Downstream it is a RETENTION input, not just content: the wmah-data sink keeps
        # every access row whose reason is non-NULL forever (wmah-data#505, V042). Do not
        # reuse this name for any other text (e.g. a denial reason) — such rows would
        # silently become kept-forever.
        "reason",
    }
)

# Upper bound on the operator-supplied reason a reveal records. The reason is free text
# that lands verbatim in the durable audit stream (and from there in Postgres), so it is
# bounded rather than trusted: long enough for a ticket reference and a sentence, short
# enough that a pasted blob is refused instead of stored.
REVEAL_REASON_MAX_LENGTH = 500


class RuntimeVaultStore:
    def __init__(
        self,
        redis: Any,
        *,
        key_prefix: str,
        master_key: bytes | None = None,
        provenance: str | None = None,
        principal: str | None = None,
    ) -> None:
        # Stamped on every audit entry this store emits, so held to the same NUL rule as
        # method arguments (see _reject_nul) — here, before the store can emit anything.
        if provenance is not None:
            _reject_nul(provenance, field_name="provenance")
        if principal is not None:
            _reject_nul(principal, field_name="principal")
        self._redis = redis
        self._prefix = f"{key_prefix}:runtime_vault"
        # Durable audit stream (metadata only). provenance/principal identify the
        # process that performed the op — the "who read it" of read_access audit;
        # the runner injects them, the admin CLI leaves them None.
        self._audit_stream_key = vault_audit_stream_key(key_prefix)
        self._provenance = provenance
        self._principal = principal
        # Metadata-only callers (wmah-secret list/inspect) construct the store without
        # a master key so operators can be granted read-only visibility without the
        # decryption capability. Guarding is LOCAL and covers seven methods, for two
        # different reasons: write_secret, read_latest, read_version, and reveal_version
        # because they cannot do their work without the key at all; activate_secret,
        # deactivate_secret and delete_secret because a keyless mutation would make "no
        # master key" mean something other than read-only (#46). So a new method needs a
        # top-of-method guard if EITHER it touches self._master_key — no type checker and
        # no AttributeError will catch a miss — or it mutates stored state, even though it
        # will never read the key.
        self._master_key = (
            validate_runtime_vault_master_key(master_key) if master_key is not None else None
        )

    async def _emit_audit_stream(
        self,
        event_type: str,
        *,
        is_lifecycle: bool = False,
        **fields: object,
    ) -> None:
        """Append a metadata-only audit event to the durable Redis Stream.

        SECURITY: only non-secret metadata is ever written here — never a secret
        value, an envelope, or a raw exception string (callers pass an error_class,
        not str(exc)). Stream fields must be flat strings. Best-effort: a stream
        failure must never break the vault operation, but a dropped *lifecycle* emit
        corrupts downstream secret-list reconstruction, so it is logged at ERROR.
        """
        if not hasattr(self._redis, "xadd"):
            return
        # Merged into fields (not written straight into entry) so it passes through the
        # allowlist loop below: the allowlist is the real safety net, and bypassing it
        # here would make the _AUDIT_STREAM_ALLOWED_FIELDS entry decorative.
        fields = {**fields, "can_decrypt": self._master_key is not None}
        entry: dict[str, str] = {"event_type": event_type, "occurred_at": utc_now_iso()}
        if self._provenance is not None:
            entry["provenance"] = self._provenance
        if self._principal is not None:
            entry["principal"] = self._principal
        for name, value in fields.items():
            if value is None:
                continue
            if name not in _AUDIT_STREAM_ALLOWED_FIELDS:
                # Defense in depth: a non-allowlisted field could carry a secret from a
                # future careless call site. Drop it; log the NAME only, never the value.
                _log_audit_event(
                    "runtime_vault_audit_field_rejected",
                    level=logging.ERROR,
                    runtime_vault_audit_event=event_type,
                    runtime_vault_audit_rejected_field=name,
                )
                continue
            entry[name] = "true" if value is True else "false" if value is False else str(value)
        try:
            await self._redis.xadd(self._audit_stream_key, entry)
        except Exception as exc:  # best-effort — never break the vault op on emit failure
            _log_audit_event(
                "runtime_vault_audit_emit_failure",
                level=logging.ERROR if is_lifecycle else logging.WARNING,
                runtime_vault_audit_event=event_type,
                runtime_vault_error_class=type(exc).__name__,
            )

    async def _emit_audit_stream_strict(self, event_type: str, **fields: object) -> None:
        """Append an audit event that the caller may not proceed without.

        Same entry shape and allowlist as _emit_audit_stream, opposite failure policy:
        every way the record can fail to land raises RuntimeVaultAuditError instead of
        being logged and passed over. A separate function on purpose — the best-effort
        one returns quietly when the client has no xadd and writes the entry minus any
        rejected field, so a caller gating plaintext on it would be gated on nothing.
        """
        if not callable(getattr(self._redis, "xadd", None)):
            raise RuntimeVaultAuditError(event_type, "redis client does not support xadd")
        fields = {**fields, "can_decrypt": self._master_key is not None}
        entry: dict[str, str] = {"event_type": event_type, "occurred_at": utc_now_iso()}
        if self._provenance is not None:
            entry["provenance"] = self._provenance
        if self._principal is not None:
            entry["principal"] = self._principal
        for name, value in fields.items():
            if value is None:
                continue
            if name not in _AUDIT_STREAM_ALLOWED_FIELDS:
                # Refused rather than dropped: writing the rest of the entry would record
                # an event that is missing what the caller meant to record. NAME only.
                _log_audit_event(
                    "runtime_vault_audit_field_rejected",
                    level=logging.ERROR,
                    runtime_vault_audit_event=event_type,
                    runtime_vault_audit_rejected_field=name,
                )
                raise RuntimeVaultAuditError(event_type, f"field {name!r} is not allowlisted")
            entry[name] = "true" if value is True else "false" if value is False else str(value)
        try:
            await self._redis.xadd(self._audit_stream_key, entry)
        except Exception as exc:
            _log_audit_event(
                "runtime_vault_audit_emit_failure",
                level=logging.ERROR,
                runtime_vault_audit_event=event_type,
                runtime_vault_error_class=type(exc).__name__,
            )
            raise RuntimeVaultAuditError(
                event_type, f"xadd failed ({type(exc).__name__})"
            ) from exc

    @property
    def all_paths_key(self) -> str:
        return f"{self._prefix}:paths"

    def path_key(self, path: str) -> str:
        return f"{self._prefix}:secret:{_path_part(path)}:meta"

    def path_versions_key(self, path: str) -> str:
        return f"{self._prefix}:secret:{_path_part(path)}:versions"

    def version_key_prefix(self, path: str) -> str:
        return f"{self._prefix}:secret:{_path_part(path)}:version:"

    def version_key(self, path: str, version: str) -> str:
        return f"{self.version_key_prefix(path)}{_version_part(version)}"

    def activation_key(self, path: str) -> str:
        return f"{self._prefix}:secret:{_path_part(path)}:active"

    @contextlib.asynccontextmanager
    async def _permission_guard(
        self,
        operation: str,
        *,
        path: str | None = None,
        version: str | None = None,
        prefix: str | None = None,
        actor: str | None = None,
    ) -> AsyncGenerator[None, None]:
        """Turn a Redis ACL denial into a typed, audited permission error.

        The authorization boundary is Redis itself; this only records a
        `runtime_vault_permission_denied` audit event (no secret values) and
        raises `RuntimeVaultPermissionError`. A denial already converted by an
        inner guard is a `RuntimeVaultError`, so nested guards never re-log it.
        """
        try:
            yield
        except _PERMISSION_DENIED_ERRORS as exc:
            _log_audit_event(
                "runtime_vault_permission_denied",
                level=logging.WARNING,
                runtime_vault_operation=operation,
                runtime_vault_path=path or "",
                runtime_vault_version=version or "",
                runtime_vault_prefix=prefix or "",
            )
            await self._emit_audit_stream(
                "permission_denied",
                secret_path=path or "",
                version=version or "",
                operation=operation,
                prefix=prefix or "",
                # None is skipped by the emitter, so a caller without an actor keeps the
                # exact entry it produced before actor was threaded through here.
                actor=actor,
                outcome="denied",
            )
            raise RuntimeVaultPermissionError(operation, path=path) from exc

    async def write_secret(
        self,
        *,
        path: str,
        value: str,
        env: str,
        service: str,
        secret_name: str | None = None,
        version: str | None = None,
        key_id: str = DEFAULT_RUNTIME_VAULT_KEY_ID,
        activate: bool = False,
        actor: str | None = None,
    ) -> RuntimeVaultSecretMetadata:
        # Guard before the try below: a metadata-only store must fail with a named
        # error rather than fall into the generic except and log a misleading warning.
        if self._master_key is None:
            raise RuntimeVaultMasterKeyRequiredError("write")
        actor = canonical_audit_actor(actor)
        canonical_path = canonical_runtime_vault_path(path)
        path_env, path_service, path_secret_name = canonical_path.split("/", 2)
        resolved_env = canonical_runtime_vault_field(env, field_name="env")
        resolved_service = canonical_runtime_vault_field(service, field_name="service")
        resolved_version = canonical_runtime_vault_version(version)
        resolved_secret_name = canonical_secret_name(secret_name or path_secret_name)
        if (resolved_env, resolved_service, resolved_secret_name) != (
            path_env,
            path_service,
            path_secret_name,
        ):
            raise ValueError("runtime vault path and metadata must refer to the same secret")
        aad = RuntimeVaultAad(
            env=resolved_env,
            service=resolved_service,
            secret_name=resolved_secret_name,
            version=resolved_version,
            key_id=canonical_runtime_vault_field(key_id, field_name="key_id"),
        )
        version_key = self.version_key(canonical_path, resolved_version)
        path_key = self.path_key(canonical_path)
        path_versions_key = self.path_versions_key(canonical_path)
        activation_key = self.activation_key(canonical_path)
        try:
            created_at = utc_now_iso()
            envelope = encrypt_secret_value(
                master_key=self._master_key,
                value=value,
                aad=aad,
                created_at=created_at,
            )
            version_record = RuntimeVaultSecretVersion(
                path=canonical_path,
                version=resolved_version,
                key_id=aad.key_id,
                created_at=created_at,
                env=aad.env,
                service=aad.service,
                secret_name=aad.secret_name,
                activated_at=created_at if activate else None,
                activated_by=actor if activate else None,
                envelope=envelope,
            )
            async with self._permission_guard(
                "write", path=canonical_path, version=resolved_version, actor=actor
            ):
                wrote, prior_active_version = await self._write_version(
                    version_key=version_key,
                    path_versions_key=path_versions_key,
                    path_key=path_key,
                    activation_key=activation_key,
                    version_record=version_record,
                    activate=activate,
                )
        except RuntimeVaultPermissionError:
            raise
        except Exception as exc:
            _log_audit_event(
                "runtime_vault_secret_write_failure",
                level=logging.WARNING,
                runtime_vault_path=canonical_path,
                runtime_vault_version=resolved_version,
                runtime_vault_error=str(exc),
            )
            raise
        if not wrote:
            raise RuntimeVaultVersionConflictError(canonical_path, resolved_version)
        _log_audit_event(
            "runtime_vault_secret_write",
            level=logging.INFO,
            runtime_vault_path=canonical_path,
            runtime_vault_version=resolved_version,
            runtime_vault_actor=actor or "",
            runtime_vault_activated=activate,
        )
        # post-state active version for downstream secret-list reconstruction:
        # write(activate=false) leaves the *existing* active version unchanged, so emit
        # the current one rather than NULL (which would misread as inactive). The write
        # has already committed, so this best-effort read must NOT fail it — on a
        # transient read error we emit None; the console labels the authoritative active
        # version from activate events, so a stale/None audit hint is safe (not the SoT).
        if activate:
            post_active_version: str | None = resolved_version
        else:
            try:
                existing_activation = await self.get_activation(canonical_path)
                post_active_version = existing_activation.version if existing_activation else None
            except Exception:  # never fail an already-committed write for an audit hint
                post_active_version = None
        await self._emit_audit_stream(
            "secret_write",
            is_lifecycle=True,
            secret_path=canonical_path,
            version=resolved_version,
            key_id=aad.key_id,
            active_version=post_active_version,
            actor=actor or "",
            outcome="ok",
        )
        if activate:
            _log_audit_event(
                "runtime_vault_secret_activate",
                level=logging.INFO,
                runtime_vault_path=canonical_path,
                runtime_vault_version=resolved_version,
                runtime_vault_actor=actor or "",
            )
            await self._emit_audit_stream(
                "secret_activate",
                is_lifecycle=True,
                secret_path=canonical_path,
                version=resolved_version,
                key_id=aad.key_id,
                active_version=resolved_version,
                # Read inside the write script, before it moves the pointer, so it is the
                # version THIS write replaced even under a concurrent activate. None
                # (nothing was active) is omitted, as on activate_secret.
                prior_active_version=prior_active_version,
                actor=actor or "",
                outcome="ok",
            )
        active_version = resolved_version if activate else None
        return version_record.metadata(active_version=active_version)

    async def list_secret_versions(
        self,
        *,
        env: str,
        service: str,
        secret_name: str,
        actor: str | None = None,
    ) -> list[RuntimeVaultSecretMetadata]:
        actor = canonical_audit_actor(actor)
        path = build_runtime_vault_path(env=env, service=service, secret_name=secret_name)
        async with self._permission_guard("inspect", path=path, actor=actor):
            versions = sorted(await self._redis.smembers(self.path_versions_key(path)))
            activation = await self.get_activation(path)
            active_version = activation.version if activation is not None else None
            items: list[RuntimeVaultSecretMetadata] = []
            for version in versions:
                record = await self._get_secret_version(path, version)
                if record is not None:
                    items.append(record.metadata(active_version=active_version))
            items.sort(key=lambda item: (item.created_at, item.version))
            # inspect is one of the two commands that run without a master key
            # (METADATA_ONLY_COMMANDS), and it discloses strictly more than list does: every
            # version of the path plus key_id, created_at, and the activation history. Until
            # #47 only list_paths emitted, so the larger disclosure was the unrecorded one and
            # a keyless inspect left no trace at all.
            #
            # Emitted HERE and not in get_activation, which looks like the more natural spot:
            # get_activation is a helper called by write_secret, activate_secret,
            # delete_secret, read_latest and resolution_status, so emitting there would attach
            # a spurious read_access to every mutation and double-count every read.
            # list_secret_versions has exactly one caller — the CLI's inspect — so one command
            # yields exactly one event.
            #
            # Emitted even when items is empty, matching list_paths' emit-on-zero: "this path
            # holds nothing" is itself an answer the caller received.
            _log_audit_event(
                "runtime_vault_read_access",
                level=logging.INFO,
                runtime_vault_path=path,
                runtime_vault_version_count=len(items),
            )
            await self._emit_audit_stream(
                "read_access",
                secret_path=path,
                operation="inspect",
                outcome="ok",
                actor=actor,
            )
            return items

    async def get_activation(self, path: str) -> RuntimeVaultActivation | None:
        canonical_path = canonical_runtime_vault_path(path)
        async with self._permission_guard("read", path=canonical_path):
            return await self._get_activation(canonical_path)

    async def list_paths(self, prefix: str, *, actor: str | None = None) -> list[str]:
        actor = canonical_audit_actor(actor)
        canonical_prefix = canonical_runtime_vault_prefix(prefix)
        async with self._permission_guard("list", prefix=canonical_prefix, actor=actor):
            paths = sorted(
                path
                for path in await self._redis.smembers(self.all_paths_key)
                if path == canonical_prefix or path.startswith(f"{canonical_prefix}/")
            )
            _log_audit_event(
                "runtime_vault_read_access",
                level=logging.INFO,
                runtime_vault_prefix=canonical_prefix,
                runtime_vault_path_count=len(paths),
            )
            await self._emit_audit_stream(
                "read_access",
                prefix=canonical_prefix,
                path_count=len(paths),
                operation="list",
                outcome="ok",
                actor=actor,
            )
            return paths

    # The whole inventory, for a caller that has no prefix to scope by. No master-key
    # guard: it neither touches the key nor mutates state (see __init__). Recorded like
    # list_paths, except that prefix is OMITTED rather than written as "" or "*" — an
    # unscoped list is a different disclosure from any prefix, and a placeholder value
    # would read as a prefix that was asked for.
    async def list_all_paths(self, *, actor: str | None = None) -> list[str]:
        actor = canonical_audit_actor(actor)
        async with self._permission_guard("list", actor=actor):
            paths = sorted(await self._redis.smembers(self.all_paths_key))
            _log_audit_event(
                "runtime_vault_read_access",
                level=logging.INFO,
                runtime_vault_path_count=len(paths),
            )
            await self._emit_audit_stream(
                "read_access",
                path_count=len(paths),
                operation="list",
                outcome="ok",
                actor=actor,
            )
            return paths

    async def resolution_status(self, path: str, version: str | None = None) -> str:
        canonical_path = canonical_runtime_vault_path(path)
        # Normalized BEFORE the guard, like every other guarded method: the guard writes
        # `version` into a permission_denied entry, so the raw argument must not reach it.
        # This also moves the 'latest' and '/' rejections ahead of the first Redis call
        # (they used to follow smembers).
        resolved_version = canonical_specific_version(version) if version is not None else None
        async with self._permission_guard("read", path=canonical_path, version=resolved_version):
            versions = await self._redis.smembers(self.path_versions_key(canonical_path))
            if resolved_version is not None:
                if resolved_version not in versions or not await self._redis.hgetall(
                    self.version_key(canonical_path, resolved_version)
                ):
                    return "version_not_found" if versions else "path_not_found"
                target_version = resolved_version
            else:
                if not versions:
                    return "path_not_found"
                activation = await self.get_activation(canonical_path)
                if activation is None:
                    return "no_active_version"
                if not await self._redis.hgetall(
                    self.version_key(canonical_path, activation.version)
                ):
                    return "active_version_missing"
                target_version = activation.version
            try:
                await self.read_version(canonical_path, target_version)
            except RuntimeVaultCryptoError:
                return "decrypt_failed"
            return "ok"

    # Guarded even though activation never decrypts — the one guard here that is policy
    # rather than cryptographic necessity (#46). Without it "no master key" would mean
    # "cannot reveal a value" while still permitting state change, and "keyless means
    # read-only" is the reading a library caller will make. The CLI has always enforced
    # exactly this (cli_admin's METADATA_ONLY_COMMANDS holds only list/inspect, so
    # activate/delete are rejected without a key source), so the guard makes the library
    # agree with the CLI instead of leaving the difference to a comment nobody reads.
    #
    # It sits ABOVE _permission_guard deliberately: a caller who may not perform the
    # operation at all should not enter the audited section and leave a permission_denied
    # trail for an attempt the vault never actually weighed.
    async def activate_secret(
        self,
        path: str,
        version: str,
        actor: str | None = None,
    ) -> RuntimeVaultActivation:
        if self._master_key is None:
            raise RuntimeVaultMasterKeyRequiredError("activate")
        actor = canonical_audit_actor(actor)
        canonical_path = canonical_runtime_vault_path(path)
        resolved_version = canonical_specific_version(version)
        activated_at = utc_now_iso()
        async with self._permission_guard(
            "activate", path=canonical_path, version=resolved_version, actor=actor
        ):
            activated, prior_active_version = await self._activate_version(
                version_key=self.version_key(canonical_path, resolved_version),
                activation_key=self.activation_key(canonical_path),
                activated_at=activated_at,
                activated_by=actor,
            )
            if not activated:
                raise RuntimeVaultNotFoundError(canonical_path, resolved_version)
            activation = await self.get_activation(canonical_path)
        if activation is None:
            raise RuntimeVaultNotFoundError(canonical_path, resolved_version)
        _log_audit_event(
            "runtime_vault_secret_activate",
            level=logging.INFO,
            runtime_vault_path=canonical_path,
            runtime_vault_version=resolved_version,
            runtime_vault_actor=actor or "",
        )
        await self._emit_audit_stream(
            "secret_activate",
            is_lifecycle=True,
            secret_path=canonical_path,
            version=resolved_version,
            active_version=resolved_version,
            # Read inside the activation script, so it is the version THIS call replaced
            # even under a concurrent activate. None (nothing was active) is omitted.
            prior_active_version=prior_active_version,
            actor=actor or "",
            outcome="ok",
        )
        return activation

    async def set_active_version(
        self,
        *,
        env: str,
        service: str,
        secret_name: str,
        version: str,
        actor: str | None = None,
    ) -> RuntimeVaultActivation:
        return await self.activate_secret(
            build_runtime_vault_path(env=env, service=service, secret_name=secret_name),
            version,
            actor=actor,
        )

    # Removes the activation pointer and nothing else, which lands the path in the state a
    # write without activation already produces: resolution_status reports
    # no_active_version and read_latest raises RuntimeVaultNoActiveVersionError, so a runner
    # job that reads the path fails from its next start. Turning it back on is an ordinary
    # activate of whichever version the operator picks.
    #
    # Guarded against a missing master key for the same reason as activate_secret, though
    # nothing is decrypted: it is a state change, and "keyless means read-only" (#46).
    #
    # A path that has no pointer, or does not exist, is refused with nothing written and
    # nothing recorded. The two are told apart only for the message, by the predicate
    # resolution_status uses, so `deactivate` and `env check` agree about the same path.
    async def deactivate_secret(
        self,
        path: str,
        *,
        actor: str | None = None,
    ) -> RuntimeVaultDeactivation:
        if self._master_key is None:
            raise RuntimeVaultMasterKeyRequiredError("deactivate")
        actor = canonical_audit_actor(actor)
        canonical_path = canonical_runtime_vault_path(path)
        async with self._permission_guard("deactivate", path=canonical_path, actor=actor):
            deactivated, prior_active_version = await self._deactivate_path(
                activation_key=self.activation_key(canonical_path),
            )
            if not deactivated:
                if await self._redis.smembers(self.path_versions_key(canonical_path)):
                    raise RuntimeVaultNoActiveVersionError(canonical_path)
                raise RuntimeVaultNotFoundError(canonical_path)
        _log_audit_event(
            "runtime_vault_secret_deactivate",
            level=logging.INFO,
            runtime_vault_path=canonical_path,
            runtime_vault_actor=actor or "",
            runtime_vault_prior_active_version=prior_active_version or "",
        )
        await self._emit_audit_stream(
            "secret_deactivate",
            is_lifecycle=True,
            secret_path=canonical_path,
            # post-state: nothing is active, so the field is omitted (None is skipped, and the
            # sink stores the missing field as NULL). Do not read that NULL as "inactive"
            # downstream: this repo's readers decide from the activation pointer, but the
            # ops-console vault read-model treats a NULL active_version as no evidence, falls
            # back to the last read's is_active_read, and so reconstructs a switched-off path
            # as active. No screen has rendered that field since wmah-ops-console#122, which
            # is why wmah-ops-console#124 was closed rather than fixed.
            active_version=None,
            # Returned by the script that deleted the pointer, so it is the version THIS
            # call switched off even when an activate raced it.
            prior_active_version=prior_active_version,
            actor=actor or "",
            outcome="ok",
        )
        return RuntimeVaultDeactivation(
            path=canonical_path,
            prior_active_version=prior_active_version,
        )

    async def read_latest(self, path: str) -> RuntimeVaultResolvedSecret:
        # Guard here too, not only in read_version: a path with no activation pointer
        # raises NotFound below and never reaches read_version, so a keyless caller
        # would be told the path is missing rather than that it cannot read at all.
        if self._master_key is None:
            raise RuntimeVaultMasterKeyRequiredError("read")
        canonical_path = canonical_runtime_vault_path(path)
        activation = await self.get_activation(canonical_path)
        if activation is None:
            # A missing activation pointer has two causes that need different
            # operator responses: the path was never written, or it was written
            # and never activated. Same predicate resolution_status() uses, so
            # `get` and `env check` cannot disagree about the same secret.
            # Only runs on the failure path, so a normal read costs nothing.
            # Membership in the versions set is not enough: a name can outlive the hash it
            # points at (eviction, a partial delete), and then "activate one" would name a
            # version that `activate` itself reports as missing. Only a version that still
            # reads back can be activated, so only that state earns the advice.
            async with self._permission_guard("read", path=canonical_path):
                has_versions = False
                for candidate in await self._redis.smembers(
                    self.path_versions_key(canonical_path)
                ):
                    if await self._redis.hgetall(self.version_key(canonical_path, candidate)):
                        has_versions = True
                        break
            if has_versions:
                raise RuntimeVaultNoActiveVersionError(canonical_path)
            raise RuntimeVaultNotFoundError(canonical_path)
        return await self.read_version(canonical_path, activation.version)

    async def read_version(self, path: str, version: str) -> RuntimeVaultResolvedSecret:
        # Guard before _permission_guard and the try below. Inside them, the
        # `except RuntimeVaultCryptoError` clause turns failures into decrypt_failure,
        # and resolution_status maps that to "decrypt_failed" — a missing key would be
        # reported as a corrupt secret, sending the operator after the wrong problem.
        if self._master_key is None:
            raise RuntimeVaultMasterKeyRequiredError("read")
        canonical_path = canonical_runtime_vault_path(path)
        resolved_version = canonical_specific_version(version)
        async with self._permission_guard("read", path=canonical_path, version=resolved_version):
            try:
                record = await self._get_secret_version(canonical_path, resolved_version)
                if record is None:
                    raise RuntimeVaultNotFoundError(canonical_path, resolved_version)
                activation = await self.get_activation(canonical_path)
                plaintext = decrypt_secret_value(
                    master_key=self._master_key, envelope=record.envelope
                )
            except RuntimeVaultCryptoError:
                _log_audit_event(
                    "runtime_vault_decrypt_failure",
                    level=logging.WARNING,
                    runtime_vault_path=canonical_path,
                    runtime_vault_version=resolved_version,
                )
                await self._emit_audit_stream(
                    "decrypt_failure",
                    secret_path=canonical_path,
                    version=resolved_version,
                    operation="read",
                    outcome="decrypt_failed",
                )
                raise
        is_active = activation is not None and activation.version == record.version
        _log_audit_event(
            "runtime_vault_read_access",
            level=logging.INFO,
            runtime_vault_path=record.path,
            runtime_vault_version=record.version,
            runtime_vault_is_active=is_active,
        )
        await self._emit_audit_stream(
            "read_access",
            secret_path=record.path,
            version=record.version,
            operation="read",
            is_active_read=is_active,
            outcome="ok",
        )
        return RuntimeVaultResolvedSecret(
            path=record.path,
            version=record.version,
            value=plaintext,
            key_id=record.key_id,
            created_at=record.created_at,
            activated_at=record.activated_at,
            activated_by=record.activated_by,
            env=record.env,
            service=record.service,
            secret_name=record.secret_name,
            is_active=is_active,
        )

    # The plaintext path for an interactive operator, kept apart from read_version so the
    # runner and `wmah-secret get` keep their best-effort audit unchanged. The order is
    # the contract:
    #   1. resolve the activation pointer and the version record — a miss raises NotFound
    #      having recorded nothing, so no audit row ever names a version that is absent;
    #   2. write read_access(operation=reveal, outcome=authorized) through the STRICT
    #      emitter — if it does not land, RuntimeVaultAuditError propagates undecrypted;
    #   3. decrypt; 4. return.
    # "authorized", not "ok": the event precedes the decrypt, so it records the decision
    # to disclose. One reveal is exactly one read_access — the post-read outcome=ok event
    # read_version emits is NOT emitted here. If decryption then fails, the best-effort
    # decrypt_failure follows the authorized event; read that pair as "authorized, nothing
    # disclosed" (an attempt recorded without a disclosure errs in the safe direction). A
    # record that fails its integrity check in step 1 yields decrypt_failure alone.
    async def reveal_version(
        self,
        path: str,
        version: str | None = None,
        *,
        actor: str,
        reason: str,
    ) -> RuntimeVaultResolvedSecret:
        # Top of method for read_version's reason: above every try and _permission_guard,
        # a keyless store is told it lacks the key — not that the path is missing or the
        # envelope corrupt — and leaves no audit trail for a reveal it could never do.
        if self._master_key is None:
            raise RuntimeVaultMasterKeyRequiredError("reveal")
        canonical_path = canonical_runtime_vault_path(path)
        requested_version = canonical_specific_version(version) if version is not None else None
        resolved_actor = actor.strip()
        if not resolved_actor:
            raise ValueError("runtime vault reveal actor is required")
        canonical_audit_actor(resolved_actor)
        resolved_reason = canonical_reveal_reason(reason)
        async with self._permission_guard(
            "reveal", path=canonical_path, version=requested_version, actor=resolved_actor
        ):
            activation = await self._get_activation(canonical_path)
            if requested_version is not None:
                target_version = requested_version
            elif activation is not None:
                target_version = activation.version
            else:
                raise RuntimeVaultNotFoundError(canonical_path)
            try:
                record = await self._get_secret_version(canonical_path, target_version)
                if record is None:
                    raise RuntimeVaultNotFoundError(canonical_path, target_version)
                is_active = activation is not None and activation.version == record.version
                await self._emit_audit_stream_strict(
                    "read_access",
                    secret_path=record.path,
                    version=record.version,
                    operation="reveal",
                    is_active_read=is_active,
                    actor=resolved_actor,
                    reason=resolved_reason,
                    outcome="authorized",
                )
                # The reason is deliberately NOT logged. It is operator free text whose
                # durable home is the audit stream; copying it into the process log would
                # spread it to a wider-read channel without adding an audit fact.
                _log_audit_event(
                    "runtime_vault_reveal_authorized",
                    level=logging.INFO,
                    runtime_vault_path=record.path,
                    runtime_vault_version=record.version,
                    runtime_vault_actor=resolved_actor,
                    runtime_vault_is_active=is_active,
                )
                plaintext = decrypt_secret_value(
                    master_key=self._master_key, envelope=record.envelope
                )
            except RuntimeVaultCryptoError:
                _log_audit_event(
                    "runtime_vault_decrypt_failure",
                    level=logging.WARNING,
                    runtime_vault_path=canonical_path,
                    runtime_vault_version=target_version,
                    runtime_vault_actor=resolved_actor,
                )
                await self._emit_audit_stream(
                    "decrypt_failure",
                    secret_path=canonical_path,
                    version=target_version,
                    operation="reveal",
                    actor=resolved_actor,
                    outcome="decrypt_failed",
                )
                raise
        return RuntimeVaultResolvedSecret(
            path=record.path,
            version=record.version,
            value=plaintext,
            key_id=record.key_id,
            created_at=record.created_at,
            activated_at=record.activated_at,
            activated_by=record.activated_by,
            env=record.env,
            service=record.service,
            secret_name=record.secret_name,
            is_active=is_active,
        )

    # Guarded against a missing master key for the same reason as activate_secret above,
    # and above _permission_guard for the same reason too.
    async def delete_secret(self, path: str, actor: str | None = None) -> RuntimeVaultSecretDeletion:
        if self._master_key is None:
            raise RuntimeVaultMasterKeyRequiredError("delete")
        actor = canonical_audit_actor(actor)
        canonical_path = canonical_runtime_vault_path(path)
        async with self._permission_guard("delete", path=canonical_path, actor=actor):
            deleted = await self._delete_path(
                path_versions_key=self.path_versions_key(canonical_path),
                path_key=self.path_key(canonical_path),
                activation_key=self.activation_key(canonical_path),
                version_key_prefix=self.version_key_prefix(canonical_path),
                path=canonical_path,
            )
        if not deleted:
            raise RuntimeVaultNotFoundError(canonical_path)
        deletion = RuntimeVaultSecretDeletion(
            path=canonical_path,
            deleted_versions=deleted.deleted_versions,
            active_version=deleted.active_version,
        )
        _log_audit_event(
            "runtime_vault_secret_delete",
            level=logging.INFO,
            runtime_vault_path=canonical_path,
            runtime_vault_actor=actor or "",
            runtime_vault_deleted_version_count=len(deletion.deleted_versions),
            runtime_vault_active_version=deletion.active_version or "",
        )
        await self._emit_audit_stream(
            "secret_delete",
            is_lifecycle=True,
            secret_path=canonical_path,
            deleted_version_count=len(deletion.deleted_versions),
            # post-state: the path is gone, so there is no active version. The version
            # that WAS active is kept as prior_active_version for the audit trail.
            active_version=None,
            prior_active_version=deletion.active_version or "",
            actor=actor or "",
            outcome="ok",
        )
        return deletion

    async def _write_version(
        self,
        *,
        version_key: str,
        path_versions_key: str,
        path_key: str,
        activation_key: str,
        version_record: RuntimeVaultSecretVersion,
        activate: bool,
    ) -> tuple[bool, str | None]:
        """Return (wrote, prior_active_version); the prior is read only when activating."""
        record_mapping = self._record_mapping(version_record)
        result = await self._eval_pinned_script(
            script_name="write_version",
            script=WRITE_VERSION_LUA,
            expected_sha=WRITE_VERSION_LUA_SHA,
            numkeys=5,
            keys_and_args=[
                version_key,
                path_versions_key,
                path_key,
                self.all_paths_key,
                activation_key,
                record_mapping["path"],
                record_mapping["version"],
                record_mapping["key_id"],
                record_mapping["created_at"],
                record_mapping["env"],
                record_mapping["service"],
                record_mapping["secret_name"],
                record_mapping["activated_at"],
                record_mapping["activated_by"],
                record_mapping["envelope"],
                "1" if activate else "0",
            ],
        )
        if not _script_result_succeeded(result):
            return False, None
        return True, _script_result_item(result[1]) or None

    async def _activate_version(
        self,
        *,
        version_key: str,
        activation_key: str,
        activated_at: str,
        activated_by: str | None,
    ) -> tuple[bool, str | None]:
        """Return (activated, prior_active_version)."""
        result = await self._eval_pinned_script(
            script_name="activate_version",
            script=ACTIVATE_VERSION_LUA,
            expected_sha=ACTIVATE_VERSION_LUA_SHA,
            numkeys=2,
            keys_and_args=[
                version_key,
                activation_key,
                activated_at,
                activated_by or "",
            ],
        )
        if not _script_result_succeeded(result):
            return False, None
        return True, _script_result_item(result[1]) or None

    async def _deactivate_path(self, *, activation_key: str) -> tuple[bool, str | None]:
        """Return (deactivated, prior_active_version)."""
        result = await self._eval_pinned_script(
            script_name="deactivate_secret",
            script=DEACTIVATE_SECRET_LUA,
            expected_sha=DEACTIVATE_SECRET_LUA_SHA,
            numkeys=1,
            keys_and_args=[activation_key],
        )
        if not _script_result_succeeded(result):
            return False, None
        return True, _script_result_item(result[1]) or None

    async def _delete_path(
        self,
        *,
        path_versions_key: str,
        path_key: str,
        activation_key: str,
        version_key_prefix: str,
        path: str,
    ) -> _RuntimeVaultDeleteScriptResult | None:
        result = await self._eval_pinned_script(
            script_name="delete_secret",
            script=DELETE_SECRET_LUA,
            expected_sha=DELETE_SECRET_LUA_SHA,
            numkeys=4,
            keys_and_args=[
                path_versions_key,
                path_key,
                activation_key,
                self.all_paths_key,
                version_key_prefix,
                path,
            ],
        )
        if not _script_result_succeeded(result):
            return None
        return _parse_delete_secret_script_result(result)

    async def _eval_pinned_script(
        self,
        *,
        script_name: str,
        script: str,
        expected_sha: str,
        numkeys: int,
        keys_and_args: list[str],
    ) -> Any:
        script_load = getattr(self._redis, "script_load", None)
        evalsha = getattr(self._redis, "evalsha", None)
        if not callable(script_load) or not callable(evalsha):
            raise RuntimeError(
                "runtime vault redis client must support script_load and evalsha for pinned runtime-vault scripts"
            )
        loaded_sha = await script_load(script)
        if str(loaded_sha) != expected_sha:
            raise RuntimeError(
                f"runtime vault {script_name} script loaded unexpected sha {loaded_sha!r}"
            )
        try:
            return await evalsha(expected_sha, numkeys, *keys_and_args)
        except NoScriptError:
            reloaded_sha = await script_load(script)
            if str(reloaded_sha) != expected_sha:
                raise RuntimeError(
                    f"runtime vault {script_name} script loaded unexpected sha {reloaded_sha!r}"
                )
            return await evalsha(expected_sha, numkeys, *keys_and_args)

    async def _get_activation(self, canonical_path: str) -> RuntimeVaultActivation | None:
        # get_activation's unguarded body, for callers already inside their own
        # _permission_guard: a denial then surfaces under THEIR operation and actor
        # instead of being recorded by get_activation's nested guard as a bare "read".
        data = await self._redis.hgetall(self.activation_key(canonical_path))
        if not data:
            return None
        return RuntimeVaultActivation(
            path=canonical_path,
            version=data["version"],
            activated_at=data["activated_at"],
            activated_by=data.get("activated_by") or None,
            env=data["env"],
            service=data["service"],
            secret_name=data["secret_name"],
        )

    async def _get_secret_version(self, path: str, version: str) -> RuntimeVaultSecretVersion | None:
        data = await self._redis.hgetall(self.version_key(path, version))
        if not data:
            return None
        try:
            envelope = RuntimeVaultEnvelope.from_dict(json.loads(data["envelope"]))
            aad = RuntimeVaultAad.from_dict(envelope.aad)
            path_value = data["path"]
            version_value = data["version"]
            key_id_value = data["key_id"]
            created_at_value = data["created_at"]
            env_value = data["env"]
            service_value = data["service"]
            secret_name_value = data["secret_name"]
            expected_path = build_runtime_vault_path(
                env=env_value,
                service=service_value,
                secret_name=secret_name_value,
            )
        except (KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
            raise RuntimeVaultCryptoError("runtime vault decryption failed") from exc
        if path_value != path or version_value != version:
            raise RuntimeVaultCryptoError("runtime vault decryption failed")
        if expected_path != path_value:
            raise RuntimeVaultCryptoError("runtime vault decryption failed")
        if (aad.env, aad.service, aad.secret_name, aad.version, aad.key_id) != (
            env_value,
            service_value,
            secret_name_value,
            version_value,
            key_id_value,
        ):
            raise RuntimeVaultCryptoError("runtime vault decryption failed")
        return RuntimeVaultSecretVersion(
            path=path_value,
            version=version_value,
            key_id=key_id_value,
            created_at=created_at_value,
            env=env_value,
            service=service_value,
            secret_name=secret_name_value,
            activated_at=data.get("activated_at") or None,
            activated_by=data.get("activated_by") or None,
            envelope=envelope,
        )

    def _record_mapping(self, record: RuntimeVaultSecretVersion) -> dict[str, str]:
        return {
            "path": record.path,
            "version": record.version,
            "key_id": record.key_id,
            "created_at": record.created_at,
            "env": record.env,
            "service": record.service,
            "secret_name": record.secret_name,
            "activated_at": record.activated_at or "",
            "activated_by": record.activated_by or "",
            "envelope": json.dumps(record.envelope.as_dict(), sort_keys=True, separators=(",", ":")),
        }



def build_runtime_vault_path(*, env: str, service: str, secret_name: str) -> str:
    return canonical_runtime_vault_path(
        "/".join(
            [
                canonical_runtime_vault_field(env, field_name="env"),
                canonical_runtime_vault_field(service, field_name="service"),
                canonical_secret_name(secret_name),
            ]
        )
    )



def canonical_runtime_vault_path(path: str) -> str:
    _reject_nul(path, field_name="path")
    stripped = path.strip().strip("/")
    if not stripped:
        raise ValueError("runtime vault path is required")
    parts = [part.strip() for part in stripped.split("/")]
    if len(parts) != 3:
        raise ValueError("runtime vault path must contain exactly env/service/secret_name")
    if any(not part for part in parts):
        raise ValueError("runtime vault path segments must be non-empty")
    return "/".join(parts)


def canonical_runtime_vault_prefix(prefix: str) -> str:
    stripped = prefix.strip().strip("/")
    if not stripped:
        raise ValueError("runtime vault prefix is required")
    parts = [part.strip() for part in stripped.split("/")]
    if len(parts) not in (1, 2, 3):
        raise ValueError(
            "runtime vault prefix must contain env or env/service or env/service/secret_name"
        )
    if any(not part for part in parts):
        raise ValueError("runtime vault prefix segments must be non-empty")
    canonical_parts = [
        canonical_runtime_vault_field(parts[0], field_name="env"),
    ]
    if len(parts) >= 2:
        canonical_parts.append(canonical_runtime_vault_field(parts[1], field_name="service"))
    if len(parts) == 3:
        canonical_parts.append(canonical_secret_name(parts[2]))
    return "/".join(canonical_parts)


def canonical_runtime_vault_version(version: str | None) -> str:
    if version is None:
        timestamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        return f"rv_{timestamp}"
    return canonical_specific_version(version)


def canonical_specific_version(version: str) -> str:
    _reject_nul(version, field_name="version")
    stripped = version.strip()
    if not stripped:
        raise ValueError("runtime vault version is required")
    if "/" in stripped:
        raise ValueError("runtime vault version must not contain '/'")
    if stripped == LATEST_VERSION:
        raise ValueError("specific runtime vault version cannot be 'latest'")
    return stripped


# PostgreSQL text cannot hold U+0000, and wmah-data's vault_audit_sink commits a batch
# together with its stream checkpoint in ONE transaction — so a single NUL in any field
# that reaches the audit stream fails that batch and, the checkpoint never advancing,
# every batch after it: one entry halts replication of the whole stream. Every
# caller-supplied text that can land in an audit field — method arguments, and the
# provenance/principal the constructor stamps on every entry — therefore passes through
# here before anything touches Redis. The message names the field and never echoes the
# value.
def _reject_nul(value: str, *, field_name: str) -> None:
    if "\x00" in value:
        raise ValueError(f"runtime vault {field_name} must not contain NUL (0x00)")


# Every method that takes an `actor` calls this first (after any master-key guard), so
# the check is one helper rather than a rule each new entry point must remember. The
# actor is returned unchanged — None stays None, so a caller without an actor keeps
# emitting exactly the entry it emitted before.
def canonical_audit_actor(actor: str | None) -> str | None:
    if actor is not None:
        _reject_nul(actor, field_name="actor")
    return actor


def canonical_reveal_reason(reason: str) -> str:
    # Neither message echoes the reason: it is operator free text, and an error string is
    # exactly where a value pasted into it by mistake would otherwise travel next.
    _reject_nul(reason, field_name="reveal reason")
    stripped = reason.strip()
    if not stripped:
        raise ValueError("runtime vault reveal reason is required")
    if len(stripped) > REVEAL_REASON_MAX_LENGTH:
        raise ValueError(
            f"runtime vault reveal reason must be at most {REVEAL_REASON_MAX_LENGTH} characters"
        )
    return stripped


def canonical_secret_name(secret_name: str) -> str:
    return canonical_runtime_vault_field(secret_name, field_name="secret_name")


def canonical_runtime_vault_field(value: str, *, field_name: str) -> str:
    _reject_nul(value, field_name=field_name)
    stripped = value.strip()
    if not stripped:
        raise ValueError(f"runtime vault {field_name} is required")
    if "/" in stripped:
        raise ValueError(f"runtime vault {field_name} must not contain '/'")
    return stripped



def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()



def _path_part(path: str) -> str:
    return quote(canonical_runtime_vault_path(path), safe="")



def _version_part(version: str) -> str:
    return quote(canonical_specific_version(version), safe="")


def _script_result_succeeded(result: Any) -> bool:
    if isinstance(result, bytes):
        result = result.decode("utf-8")
    if isinstance(result, (list, tuple)):
        if not result:
            return False
        return _script_result_succeeded(result[0])
    return str(result) == "1"


def _parse_delete_secret_script_result(result: Any) -> _RuntimeVaultDeleteScriptResult:
    if not isinstance(result, (list, tuple)) or len(result) < 2:
        raise RuntimeError("runtime vault delete_secret script returned malformed payload")
    marker = _script_result_item(result[0])
    if marker != "1":
        raise RuntimeError(f"runtime vault delete_secret script returned unexpected status {marker!r}")
    active_version = _script_result_item(result[1]) or None
    deleted_versions = tuple(_script_result_item(item) for item in result[2:])
    return _RuntimeVaultDeleteScriptResult(
        deleted_versions=deleted_versions,
        active_version=active_version,
    )


def _script_result_item(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bytes):
        return value.decode("utf-8")
    return str(value)
