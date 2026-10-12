from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


class RuntimeVaultError(Exception):
    """Base runtime-vault error."""


class RuntimeVaultCryptoError(RuntimeVaultError):
    """Raised when encrypted runtime-vault data cannot be trusted or decrypted."""


class RuntimeVaultNotFoundError(RuntimeVaultError):
    def __init__(self, path: str, version: str | None = None) -> None:
        self.path = path
        self.version = version
        target = f"{path}@{version}" if version is not None else path
        super().__init__(f"runtime vault secret not found: {target}")


class RuntimeVaultNoActiveVersionError(RuntimeVaultNotFoundError):
    """The path exists and holds versions, but none of them is activated.

    Subclasses NotFound on purpose: callers that fail closed on a missing secret
    keep doing so (the bootstrap runner classifies on RuntimeVaultNotFoundError,
    and an unactivated binding must stay a hard failure there). What changes is
    the message, which is the part an operator reads and acts on -- "not found"
    sends them looking for a write that never landed, when the write did land
    and only the activation pointer is absent.

    resolution_status() already reported these as two distinct reasons
    ("path_not_found" vs "no_active_version"); this makes the read path agree.
    """

    def __init__(self, path: str) -> None:
        self.path = path
        self.version = None
        # Skip RuntimeVaultNotFoundError.__init__ so the "not found" wording is
        # not built at all; the attributes it would set are assigned above.
        RuntimeVaultError.__init__(
            self,
            f"runtime vault secret has no active version: {path}; "
            f"activate one with 'wmah-secret activate {path} --version <version>' "
            f"(list versions with 'wmah-secret inspect {path}')",
        )


class RuntimeVaultVersionConflictError(RuntimeVaultError):
    def __init__(self, path: str, version: str) -> None:
        self.path = path
        self.version = version
        super().__init__(f"runtime vault version already exists: {path}@{version}")


class RuntimeVaultPermissionError(RuntimeVaultError):
    """Raised when the Redis principal is not authorized for a runtime-vault key."""

    def __init__(self, operation: str, *, path: str | None = None) -> None:
        self.operation = operation
        self.path = path
        target = f" for {path}" if path else ""
        super().__init__(f"runtime vault permission denied: {operation}{target}")


class RuntimeVaultAuditError(RuntimeVaultError):
    """Raised when an audit record that MUST precede an operation could not be written.

    Only the strict emitter behind reveal_version raises it, and it is raised before the
    value is decrypted, so a caller that sees it has been given no plaintext. Deliberately
    NOT a RuntimeVaultCryptoError: reveal_version catches that type to report
    decrypt_failure, and an unwritable audit stream says nothing about the envelope.
    The message names the event type and the failure mode only, never a field value.
    """

    def __init__(self, event_type: str, detail: str) -> None:
        self.event_type = event_type
        super().__init__(f"runtime vault audit record not written for {event_type}: {detail}")


class RuntimeVaultMasterKeyRequiredError(RuntimeVaultError):
    """Raised when an operation needs the master key but the store has none.

    Deliberately NOT a RuntimeVaultCryptoError: read_version catches that type to
    report decrypt_failure, and resolution_status turns it into "decrypt_failed".
    Inheriting from it would make a missing key indistinguishable from a corrupt
    envelope — an operator would read "decrypt_failed" and conclude the stored
    secret is damaged.
    """

    def __init__(self, operation: str) -> None:
        self.operation = operation
        super().__init__(f"runtime vault master key is required for {operation}")


@dataclass(frozen=True)
class RuntimeVaultAad:
    env: str
    service: str
    secret_name: str
    version: str
    key_id: str

    def as_dict(self) -> dict[str, str]:
        return {
            "env": self.env,
            "service": self.service,
            "secret_name": self.secret_name,
            "version": self.version,
            "key_id": self.key_id,
        }

    @classmethod
    def from_dict(cls, data: dict[str, str]) -> "RuntimeVaultAad":
        required = ("env", "service", "secret_name", "version", "key_id")
        missing = [field for field in required if not data.get(field)]
        if missing:
            raise ValueError(f"runtime vault aad missing fields: {', '.join(missing)}")
        return cls(
            env=str(data["env"]),
            service=str(data["service"]),
            secret_name=str(data["secret_name"]),
            version=str(data["version"]),
            key_id=str(data["key_id"]),
        )


@dataclass(frozen=True)
class RuntimeVaultEnvelope:
    schema_version: int
    alg: str
    key_id: str
    nonce: str
    ciphertext: str
    aad: dict[str, str]
    created_at: str

    def as_dict(self) -> dict[str, Any]:
        return {
            "schema_version": self.schema_version,
            "alg": self.alg,
            "key_id": self.key_id,
            "nonce": self.nonce,
            "ciphertext": self.ciphertext,
            "aad": self.aad,
            "created_at": self.created_at,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "RuntimeVaultEnvelope":
        aad = data.get("aad")
        if not isinstance(aad, dict):
            raise ValueError("runtime vault envelope aad must be an object")
        normalized_aad = {str(key): str(value) for key, value in aad.items()}
        RuntimeVaultAad.from_dict(normalized_aad)
        return cls(
            schema_version=int(data["schema_version"]),
            alg=str(data["alg"]),
            key_id=str(data["key_id"]),
            nonce=str(data["nonce"]),
            ciphertext=str(data["ciphertext"]),
            aad=normalized_aad,
            created_at=str(data["created_at"]),
        )


@dataclass(frozen=True)
class RuntimeVaultSecretVersion:
    path: str
    version: str
    key_id: str
    created_at: str
    env: str
    service: str
    secret_name: str
    activated_at: str | None
    activated_by: str | None
    envelope: RuntimeVaultEnvelope

    def metadata(self, *, active_version: str | None) -> "RuntimeVaultSecretMetadata":
        return RuntimeVaultSecretMetadata(
            path=self.path,
            version=self.version,
            key_id=self.key_id,
            created_at=self.created_at,
            activated_at=self.activated_at,
            activated_by=self.activated_by,
            env=self.env,
            service=self.service,
            secret_name=self.secret_name,
            is_active=self.version == active_version,
        )


@dataclass(frozen=True)
class RuntimeVaultSecretMetadata:
    path: str
    version: str
    key_id: str
    created_at: str
    activated_at: str | None
    activated_by: str | None
    env: str
    service: str
    secret_name: str
    is_active: bool


@dataclass(frozen=True)
class RuntimeVaultResolvedSecret:
    path: str
    version: str
    # Kept out of repr so the plaintext cannot reach a log line or a traceback through an
    # f-string or a debugger print of the object. asdict() still includes it, which is
    # what `wmah-secret get` serializes.
    value: str = field(repr=False)
    key_id: str
    created_at: str
    activated_at: str | None
    activated_by: str | None
    env: str
    service: str
    secret_name: str
    is_active: bool


@dataclass(frozen=True)
class RuntimeVaultSecretDeletion:
    path: str
    deleted_versions: tuple[str, ...]
    active_version: str | None


@dataclass(frozen=True)
class RuntimeVaultDeactivation:
    path: str
    prior_active_version: str | None


@dataclass(frozen=True)
class RuntimeVaultActivation:
    path: str
    version: str
    activated_at: str
    activated_by: str | None
    env: str
    service: str
    secret_name: str
