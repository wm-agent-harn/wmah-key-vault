from __future__ import annotations

import base64
import binascii
import json
import os
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from wm_runtime_vault.models import RuntimeVaultAad, RuntimeVaultCryptoError, RuntimeVaultEnvelope

RUNTIME_VAULT_SCHEMA_VERSION = 1
RUNTIME_VAULT_ALGORITHM = "AES-256-GCM"
DEFAULT_RUNTIME_VAULT_KEY_ID = "runtime-vault-primary"
LATEST_VERSION = "latest"


def load_runtime_vault_master_key(raw_value: bytes | str) -> bytes:
    if isinstance(raw_value, bytes):
        if len(raw_value) == 32:
            return raw_value
        candidate = raw_value.strip()
        if len(candidate) == 32:
            return candidate
    else:
        raw_bytes = raw_value.encode("utf-8")
        candidate = raw_bytes.strip()
        if len(candidate) == 32:
            return candidate
    for decoder in (_decode_standard_b64, _decode_urlsafe_b64):
        decoded = decoder(candidate)
        if decoded is not None and len(decoded) == 32:
            return decoded
    raise ValueError("runtime vault master key must decode to exactly 32 bytes")



def validate_runtime_vault_master_key(master_key: bytes) -> bytes:
    if len(master_key) != 32:
        raise ValueError("runtime vault master key must be exactly 32 bytes")
    return master_key



def encrypt_secret_value(*, master_key: bytes, value: str, aad: RuntimeVaultAad, created_at: str) -> RuntimeVaultEnvelope:
    nonce = os.urandom(12)
    ciphertext = AESGCM(validate_runtime_vault_master_key(master_key)).encrypt(
        nonce,
        value.encode("utf-8"),
        serialize_aad_bytes(aad),
    )
    return RuntimeVaultEnvelope(
        schema_version=RUNTIME_VAULT_SCHEMA_VERSION,
        alg=RUNTIME_VAULT_ALGORITHM,
        key_id=aad.key_id,
        nonce=urlsafe_b64encode(nonce),
        ciphertext=urlsafe_b64encode(ciphertext),
        aad=aad.as_dict(),
        created_at=created_at,
    )



def decrypt_secret_value(*, master_key: bytes, envelope: RuntimeVaultEnvelope) -> str:
    if envelope.schema_version != RUNTIME_VAULT_SCHEMA_VERSION:
        raise RuntimeVaultCryptoError("runtime vault decryption failed")
    if envelope.alg != RUNTIME_VAULT_ALGORITHM:
        raise RuntimeVaultCryptoError("runtime vault decryption failed")
    try:
        aad = RuntimeVaultAad.from_dict(envelope.aad)
        if aad.key_id != envelope.key_id:
            raise RuntimeVaultCryptoError("runtime vault decryption failed")
        plaintext = AESGCM(validate_runtime_vault_master_key(master_key)).decrypt(
            urlsafe_b64decode(envelope.nonce),
            urlsafe_b64decode(envelope.ciphertext),
            serialize_aad_bytes(aad),
        )
        return plaintext.decode("utf-8")
    except (InvalidTag, ValueError, UnicodeDecodeError, binascii.Error) as exc:
        raise RuntimeVaultCryptoError("runtime vault decryption failed") from exc



def serialize_aad_bytes(aad: RuntimeVaultAad) -> bytes:
    return json.dumps(aad.as_dict(), sort_keys=True, separators=(",", ":")).encode("utf-8")



def urlsafe_b64encode(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")



def urlsafe_b64decode(value: str) -> bytes:
    padding = (-len(value)) % 4
    return base64.urlsafe_b64decode(value + ("=" * padding))



def _decode_standard_b64(value: bytes) -> bytes | None:
    try:
        return base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError):
        return None



def _decode_urlsafe_b64(value: bytes) -> bytes | None:
    try:
        return urlsafe_b64decode(value.decode("ascii"))
    except (binascii.Error, UnicodeDecodeError, ValueError):
        return None
