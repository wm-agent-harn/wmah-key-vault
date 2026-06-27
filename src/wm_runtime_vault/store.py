from __future__ import annotations

import json
import logging
from datetime import datetime, timezone
from typing import Any
from urllib.parse import quote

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
    RuntimeVaultCryptoError,
    RuntimeVaultEnvelope,
    RuntimeVaultNotFoundError,
    RuntimeVaultResolvedSecret,
    RuntimeVaultSecretMetadata,
    RuntimeVaultSecretVersion,
    RuntimeVaultVersionConflictError,
)

_AUDIT_LOGGER = logging.getLogger("wm_runtime_vault.audit")


def _log_audit_event(event: str, *, level: int, **extra: object) -> None:
    _AUDIT_LOGGER.log(
        level,
        event,
        extra={
            "runtime_vault_event": event,
            **extra,
        },
    )


class RuntimeVaultStore:
    def __init__(self, redis: Any, *, key_prefix: str, master_key: bytes) -> None:
        self._redis = redis
        self._prefix = f"{key_prefix}:runtime_vault"
        self._master_key = validate_runtime_vault_master_key(master_key)

    @property
    def all_paths_key(self) -> str:
        return f"{self._prefix}:paths"

    def path_key(self, path: str) -> str:
        return f"{self._prefix}:secret:{_path_part(path)}:meta"

    def path_versions_key(self, path: str) -> str:
        return f"{self._prefix}:secret:{_path_part(path)}:versions"

    def version_key(self, path: str, version: str) -> str:
        return f"{self._prefix}:secret:{_path_part(path)}:version:{_version_part(version)}"

    def activation_key(self, path: str) -> str:
        return f"{self._prefix}:secret:{_path_part(path)}:active"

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
        previous_path_metadata = await self._redis.hgetall(path_key)
        previous_activation = await self._redis.hgetall(activation_key) if activate else None
        path_was_known = bool(previous_path_metadata) or canonical_path in await self._redis.smembers(self.all_paths_key)
        if not await self._claim_version_key(version_key):
            raise RuntimeVaultVersionConflictError(canonical_path, resolved_version)
        try:
            created_at = utc_now_iso()
            path_metadata_mapping = {
                "path": canonical_path,
                "env": aad.env,
                "service": aad.service,
                "secret_name": aad.secret_name,
                "created_at": created_at,
                "updated_at": created_at,
            }
            activation_mapping = (
                self._activation_mapping(
                    path=canonical_path,
                    version=resolved_version,
                    activated_at=created_at,
                    activated_by=actor,
                    env=aad.env,
                    service=aad.service,
                    secret_name=aad.secret_name,
                )
                if activate
                else None
            )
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
            await self._redis.hset(version_key, mapping=self._record_mapping(version_record))
            await self._redis.sadd(path_versions_key, resolved_version)
            await self._redis.hset(path_key, mapping=path_metadata_mapping)
            await self._redis.sadd(self.all_paths_key, canonical_path)
            if activation_mapping is not None:
                await self._redis.hset(activation_key, mapping=activation_mapping)
        except Exception as exc:
            _log_audit_event(
                "runtime_vault_secret_write_failure",
                level=logging.WARNING,
                runtime_vault_path=canonical_path,
                runtime_vault_version=resolved_version,
                runtime_vault_error=str(exc),
            )
            await self._cleanup_failed_secret_write(
                path=canonical_path,
                version=resolved_version,
                version_key=version_key,
                path_key=path_key,
                path_versions_key=path_versions_key,
                activation_key=activation_key,
                previous_path_metadata=previous_path_metadata,
                previous_activation=previous_activation,
                expected_path_metadata=path_metadata_mapping,
                expected_activation=activation_mapping,
                path_was_known=path_was_known,
            )
            raise
        _log_audit_event(
            "runtime_vault_secret_write",
            level=logging.INFO,
            runtime_vault_path=canonical_path,
            runtime_vault_version=resolved_version,
            runtime_vault_actor=actor or "",
            runtime_vault_activated=activate,
        )
        if activate:
            _log_audit_event(
                "runtime_vault_secret_activate",
                level=logging.INFO,
                runtime_vault_path=canonical_path,
                runtime_vault_version=resolved_version,
                runtime_vault_actor=actor or "",
            )
        active_version = resolved_version if activate else None
        return version_record.metadata(active_version=active_version)

    async def list_secret_versions(
        self,
        *,
        env: str,
        service: str,
        secret_name: str,
    ) -> list[RuntimeVaultSecretMetadata]:
        path = build_runtime_vault_path(env=env, service=service, secret_name=secret_name)
        versions = sorted(await self._redis.smembers(self.path_versions_key(path)))
        activation = await self.get_activation(path)
        active_version = activation.version if activation is not None else None
        items: list[RuntimeVaultSecretMetadata] = []
        for version in versions:
            record = await self._get_secret_version(path, version)
            if record is not None:
                items.append(record.metadata(active_version=active_version))
        items.sort(key=lambda item: (item.created_at, item.version))
        return items

    async def get_activation(self, path: str) -> RuntimeVaultActivation | None:
        canonical_path = canonical_runtime_vault_path(path)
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

    async def activate_secret(
        self,
        path: str,
        version: str,
        actor: str | None = None,
    ) -> RuntimeVaultActivation:
        canonical_path = canonical_runtime_vault_path(path)
        resolved_version = canonical_specific_version(version)
        record = await self._get_secret_version(canonical_path, resolved_version)
        if record is None:
            raise RuntimeVaultNotFoundError(canonical_path, resolved_version)
        activated_at = utc_now_iso()
        await self._redis.hset(
            self.version_key(canonical_path, resolved_version),
            mapping={"activated_at": activated_at, "activated_by": actor or ""},
        )
        await self._write_activation(
            canonical_path,
            version=resolved_version,
            activated_at=activated_at,
            activated_by=actor,
            env=record.env,
            service=record.service,
            secret_name=record.secret_name,
        )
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

    async def read_latest(self, path: str) -> RuntimeVaultResolvedSecret:
        canonical_path = canonical_runtime_vault_path(path)
        activation = await self.get_activation(canonical_path)
        if activation is None:
            raise RuntimeVaultNotFoundError(canonical_path)
        return await self.read_version(canonical_path, activation.version)

    async def read_version(self, path: str, version: str) -> RuntimeVaultResolvedSecret:
        canonical_path = canonical_runtime_vault_path(path)
        resolved_version = canonical_specific_version(version)
        try:
            record = await self._get_secret_version(canonical_path, resolved_version)
            if record is None:
                raise RuntimeVaultNotFoundError(canonical_path, resolved_version)
            activation = await self.get_activation(canonical_path)
            plaintext = decrypt_secret_value(master_key=self._master_key, envelope=record.envelope)
        except RuntimeVaultCryptoError:
            _log_audit_event(
                "runtime_vault_decrypt_failure",
                level=logging.WARNING,
                runtime_vault_path=canonical_path,
                runtime_vault_version=resolved_version,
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
            is_active=activation is not None and activation.version == record.version,
        )

    async def _write_activation(
        self,
        path: str,
        *,
        version: str,
        activated_at: str,
        activated_by: str | None,
        env: str,
        service: str,
        secret_name: str,
    ) -> None:
        await self._redis.hset(
            self.activation_key(path),
            mapping=self._activation_mapping(
                path=path,
                version=version,
                activated_at=activated_at,
                activated_by=activated_by,
                env=env,
                service=service,
                secret_name=secret_name,
            ),
        )

    def _activation_mapping(
        self,
        *,
        path: str,
        version: str,
        activated_at: str,
        activated_by: str | None,
        env: str,
        service: str,
        secret_name: str,
    ) -> dict[str, str]:
        return {
            "path": path,
            "version": version,
            "activated_at": activated_at,
            "activated_by": activated_by or "",
            "env": env,
            "service": service,
            "secret_name": secret_name,
        }

    async def _claim_version_key(self, version_key: str) -> bool:
        hsetnx = getattr(self._redis, "hsetnx", None)
        if callable(hsetnx):
            claimed = await hsetnx(version_key, "_claim", "1")
            return bool(claimed)
        raise RuntimeError("runtime vault redis client must support hsetnx for atomic version claims")

    async def _cleanup_failed_secret_write(
        self,
        *,
        path: str,
        version: str,
        version_key: str,
        path_key: str,
        path_versions_key: str,
        activation_key: str,
        previous_path_metadata: dict[str, str],
        previous_activation: dict[str, str] | None,
        expected_path_metadata: dict[str, str],
        expected_activation: dict[str, str] | None,
        path_was_known: bool,
    ) -> None:
        try:
            await self._delete_key(version_key)
            await self._remove_set_member(path_versions_key, version)
            current_path_metadata = await self._redis.hgetall(path_key)
            if current_path_metadata == expected_path_metadata:
                if previous_path_metadata:
                    await self._redis.hset(path_key, mapping=previous_path_metadata)
                else:
                    await self._delete_key(path_key)
            if expected_activation is not None:
                current_activation = await self._redis.hgetall(activation_key)
                if current_activation == expected_activation:
                    if previous_activation:
                        await self._redis.hset(activation_key, mapping=previous_activation)
                    else:
                        await self._delete_key(activation_key)
            if not path_was_known:
                remaining_path_metadata = await self._redis.hgetall(path_key)
                remaining_versions = await self._redis.smembers(path_versions_key)
                if not remaining_path_metadata and not remaining_versions:
                    await self._remove_set_member(self.all_paths_key, path)
        except Exception as cleanup_exc:  # noqa: BLE001 - best-effort cleanup must not mask the original write failure
            _log_audit_event(
                "runtime_vault_secret_write_cleanup_failure",
                level=logging.WARNING,
                runtime_vault_path=path,
                runtime_vault_version=version,
                runtime_vault_error=str(cleanup_exc),
            )

    async def _delete_key(self, key: str) -> None:
        delete = getattr(self._redis, "delete", None)
        if not callable(delete):
            raise RuntimeError("runtime vault redis client must support delete for failed write cleanup")
        await delete(key)

    async def _remove_set_member(self, key: str, value: str) -> None:
        srem = getattr(self._redis, "srem", None)
        if not callable(srem):
            raise RuntimeError("runtime vault redis client must support srem for failed write cleanup")
        await srem(key, value)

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
    stripped = path.strip().strip("/")
    if not stripped:
        raise ValueError("runtime vault path is required")
    parts = [part.strip() for part in stripped.split("/")]
    if len(parts) != 3:
        raise ValueError("runtime vault path must contain exactly env/service/secret_name")
    if any(not part for part in parts):
        raise ValueError("runtime vault path segments must be non-empty")
    return "/".join(parts)


def canonical_runtime_vault_version(version: str | None) -> str:
    if version is None:
        timestamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        return f"rv_{timestamp}"
    return canonical_specific_version(version)


def canonical_specific_version(version: str) -> str:
    stripped = version.strip()
    if not stripped:
        raise ValueError("runtime vault version is required")
    if "/" in stripped:
        raise ValueError("runtime vault version must not contain '/'")
    if stripped == LATEST_VERSION:
        raise ValueError("specific runtime vault version cannot be 'latest'")
    return stripped


def canonical_secret_name(secret_name: str) -> str:
    return canonical_runtime_vault_field(secret_name, field_name="secret_name")


def canonical_runtime_vault_field(value: str, *, field_name: str) -> str:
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
