from __future__ import annotations

import os
from pathlib import Path

import pytest

from wm_runtime_vault import master_key as master_key_module
from wm_runtime_vault.crypto import decrypt_secret_value, encrypt_secret_value, load_runtime_vault_master_key
from wm_runtime_vault.master_key import (
    RuntimeVaultMasterKeySourceError,
    load_master_key,
    load_master_key_from_credential_path,
)
from wm_runtime_vault.models import RuntimeVaultAad, RuntimeVaultCryptoError, RuntimeVaultEnvelope

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"


def test_load_runtime_vault_master_key_accepts_raw_and_base64url() -> None:
    encoded = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY"
    assert load_runtime_vault_master_key(RAW_MASTER_KEY) == RAW_MASTER_KEY
    assert load_runtime_vault_master_key(RAW_MASTER_KEY + b"\n") == RAW_MASTER_KEY
    assert load_runtime_vault_master_key(encoded) == RAW_MASTER_KEY


def test_decrypt_secret_value_normalizes_malformed_aad() -> None:
    envelope = encrypt_secret_value(
        master_key=RAW_MASTER_KEY,
        value="postgres://user:pass@db/v1",
        aad=RuntimeVaultAad(
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_20260627_v1",
            key_id="runtime-vault-primary",
        ),
        created_at="2026-06-27T00:00:00+00:00",
    )
    malformed = RuntimeVaultEnvelope(
        schema_version=envelope.schema_version,
        alg=envelope.alg,
        key_id=envelope.key_id,
        nonce=envelope.nonce,
        ciphertext=envelope.ciphertext,
        aad={key: value for key, value in envelope.aad.items() if key != "key_id"},
        created_at=envelope.created_at,
    )

    with pytest.raises(RuntimeVaultCryptoError, match="runtime vault decryption failed"):
        decrypt_secret_value(master_key=RAW_MASTER_KEY, envelope=malformed)



def test_load_master_key_supports_fd_and_platform_credential_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    credential_dir = tmp_path / "run" / "credentials"
    credential_dir.mkdir(parents=True)
    key_path = credential_dir / "runtime-vault-master.bin"
    key_path.write_bytes(RAW_MASTER_KEY)
    monkeypatch.setattr(
        master_key_module,
        "ALLOWED_PLATFORM_MASTER_KEY_DIRS",
        (f"{credential_dir.as_posix()}/",),
    )

    assert load_master_key(master_key_file=str(key_path), master_key_fd=None) == RAW_MASTER_KEY

    fd_handle = os.open(key_path, os.O_RDONLY)
    os.set_inheritable(fd_handle, True)
    monkeypatch.setenv(master_key_module.INHERITED_FDS_ENV, str(fd_handle))
    try:
        assert load_master_key(master_key_file=None, master_key_fd=fd_handle) == RAW_MASTER_KEY
        assert os.get_inheritable(fd_handle) is False
    finally:
        os.close(fd_handle)



def test_load_master_key_rejects_operator_managed_files_missing_sources_and_non_inherited_or_non_credential_fds(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    key_path = tmp_path / "runtime-vault-master.bin"
    key_path.write_bytes(RAW_MASTER_KEY)

    with pytest.raises(RuntimeVaultMasterKeySourceError, match="platform-managed credential paths"):
        load_master_key(master_key_file=str(key_path), master_key_fd=None)

    credential_dir = tmp_path / "run" / "credentials"
    credential_dir.mkdir(parents=True)
    allowed_path = credential_dir / "runtime-vault-master.bin"
    allowed_path.write_bytes(RAW_MASTER_KEY)
    monkeypatch.setattr(
        master_key_module,
        "ALLOWED_PLATFORM_MASTER_KEY_DIRS",
        (f"{credential_dir.as_posix()}/",),
    )

    local_fd = os.open(allowed_path, os.O_RDONLY)
    monkeypatch.delenv(master_key_module.INHERITED_FDS_ENV, raising=False)
    try:
        with pytest.raises(RuntimeVaultMasterKeySourceError, match="must point to a platform-managed credential file"):
            load_master_key(master_key_file=None, master_key_fd=local_fd)
    finally:
        os.close(local_fd)

    read_fd, write_fd = os.pipe()
    try:
        with pytest.raises(RuntimeVaultMasterKeySourceError, match="must point to a platform-managed credential file"):
            load_master_key(master_key_file=None, master_key_fd=read_fd)
    finally:
        os.close(read_fd)
        os.close(write_fd)

    with pytest.raises(RuntimeVaultMasterKeySourceError, match="exactly one master key source"):
        load_master_key(master_key_file=str(key_path), master_key_fd=3)

    with pytest.raises(RuntimeVaultMasterKeySourceError, match="exactly one master key source"):
        load_master_key(master_key_file=None, master_key_fd=None)


def test_dev_master_key_loads_only_with_explicit_opt_in(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    dev_dir = tmp_path / ".wmah-key-vault"
    dev_dir.mkdir()
    key_path = dev_dir / "master.key"
    key_path.write_bytes(RAW_MASTER_KEY)

    # Even with prod-shaped provenance/principal env set, the default (non-opt-in)
    # path rejects the dev key — the gate is the explicit flag, not provenance.
    monkeypatch.setenv("WM_RUNTIME_VAULT_RUNNER_PROVENANCE", "gateway_bootstrap")
    monkeypatch.setenv("WM_RUNTIME_VAULT_GATEWAY_BOOTSTRAP_REDIS_PRINCIPAL", "rv_gateway")
    with pytest.raises(RuntimeVaultMasterKeySourceError, match="platform-managed credential paths"):
        load_master_key(master_key_file=str(key_path), master_key_fd=None)
    with pytest.raises(RuntimeVaultMasterKeySourceError, match="platform-managed credential paths"):
        load_master_key_from_credential_path(str(key_path))

    # Explicit opt-in loads it.
    assert (
        load_master_key(master_key_file=str(key_path), master_key_fd=None, allow_dev_key=True)
        == RAW_MASTER_KEY
    )
    assert load_master_key_from_credential_path(str(key_path), allow_dev_key=True) == RAW_MASTER_KEY
