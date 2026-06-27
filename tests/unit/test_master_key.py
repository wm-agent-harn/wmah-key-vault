from __future__ import annotations

import os
from pathlib import Path

import pytest

from wm_runtime_vault.crypto import load_runtime_vault_master_key
from wm_runtime_vault import master_key as master_key_module
from wm_runtime_vault.master_key import RuntimeVaultMasterKeySourceError, load_master_key

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"


def test_load_runtime_vault_master_key_accepts_raw_and_base64url() -> None:
    encoded = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY"
    assert load_runtime_vault_master_key(RAW_MASTER_KEY) == RAW_MASTER_KEY
    assert load_runtime_vault_master_key(encoded) == RAW_MASTER_KEY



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
