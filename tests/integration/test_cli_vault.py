from __future__ import annotations

import json
import stat
from pathlib import Path

import pytest

from wm_runtime_vault import cli_vault
from wm_runtime_vault.master_key import (
    RuntimeVaultMasterKeySourceError,
    load_master_key,
    load_master_key_from_credential_path,
)


def _dev_key_path(home: Path) -> Path:
    return home / ".wmah-key-vault" / "master.key"


def test_wm_vault_init_creates_dev_key_with_locked_down_perms(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    assert cli_vault.main(["init"]) == 0
    payload = json.loads(capsys.readouterr().out)
    key_path = _dev_key_path(tmp_path)
    assert Path(payload["path"]) == key_path
    assert key_path.exists()
    assert len(key_path.read_bytes()) == 32
    assert stat.S_IMODE(key_path.stat().st_mode) == 0o600
    assert stat.S_IMODE(key_path.parent.stat().st_mode) == 0o700


def test_wm_vault_init_key_is_dev_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    cli_vault.main(["init"])
    capsys.readouterr()
    key_path = _dev_key_path(tmp_path)

    # Loadable only through the explicit dev opt-in.
    assert (
        load_master_key_from_credential_path(str(key_path), allow_dev_key=True)
        == key_path.read_bytes()
    )
    # The normal runner/admin call path (default, no opt-in) rejects it.
    with pytest.raises(RuntimeVaultMasterKeySourceError, match="platform-managed credential paths"):
        load_master_key(master_key_file=str(key_path), master_key_fd=None)


def test_wm_vault_init_refuses_overwrite_without_force(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    cli_vault.main(["init"])
    capsys.readouterr()
    first = _dev_key_path(tmp_path).read_bytes()
    with pytest.raises(SystemExit, match="already exists"):
        cli_vault.main(["init"])
    assert _dev_key_path(tmp_path).read_bytes() == first


def test_wm_vault_init_force_overwrites(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    cli_vault.main(["init"])
    capsys.readouterr()
    first = _dev_key_path(tmp_path).read_bytes()
    assert cli_vault.main(["init", "--force"]) == 0
    capsys.readouterr()
    assert _dev_key_path(tmp_path).read_bytes() != first


def test_wm_vault_init_refuses_to_write_through_a_symlink(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    dev_dir = tmp_path / ".wmah-key-vault"
    dev_dir.mkdir(mode=0o700)
    outside_target = tmp_path / "evil-target"
    key_path = dev_dir / "master.key"
    key_path.symlink_to(outside_target)

    # A symlink at the key path must never be written through (O_EXCL / O_NOFOLLOW).
    with pytest.raises(SystemExit):
        cli_vault.main(["init"])
    assert not outside_target.exists()

    # --force must refuse to follow the symlink rather than overwrite its target.
    with pytest.raises(SystemExit):
        cli_vault.main(["init", "--force"])
    assert not outside_target.exists()


def test_wm_vault_init_refuses_symlinked_dev_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    outside = tmp_path / "outside"
    outside.mkdir()
    dev_dir = tmp_path / ".wmah-key-vault"
    dev_dir.symlink_to(outside)  # the dev directory itself is a symlink

    # A symlinked parent directory must be refused before any key is written,
    # so the key never lands outside the dev directory (O_NOFOLLOW only guards
    # the final component).
    with pytest.raises(SystemExit):
        cli_vault.main(["init"])
    assert not (outside / "master.key").exists()
