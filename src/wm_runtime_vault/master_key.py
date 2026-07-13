from __future__ import annotations

import os
from pathlib import Path

from wm_runtime_vault.crypto import load_runtime_vault_master_key

ALLOWED_PLATFORM_MASTER_KEY_DIRS = (
    "/run/credentials/",
    "/var/run/credentials/",
    "/run/secrets/",
    "/var/run/secrets/",
)

INHERITED_FDS_ENV = "WM_RUNTIME_VAULT_INHERITED_FDS"

# Dev-only master-key location. Kept structurally separate from
# ALLOWED_PLATFORM_MASTER_KEY_DIRS and only ever reachable when a call site
# explicitly opts in via allow_dev_key=True.
DEV_ONLY_MASTER_KEY_SUBDIR = ".wmah-key-vault"
DEV_ONLY_MASTER_KEY_FILE_NAME = "master.key"


class RuntimeVaultMasterKeySourceError(Exception):
    """Raised when the runtime-vault master key source is invalid."""



def load_master_key(
    *,
    master_key_file: str | None,
    master_key_fd: int | None,
    allow_dev_key: bool = False,
) -> bytes:
    if bool(master_key_file) == bool(master_key_fd is not None):
        raise RuntimeVaultMasterKeySourceError("exactly one master key source must be provided")
    if master_key_file is not None:
        return load_master_key_from_credential_path(master_key_file, allow_dev_key=allow_dev_key)
    assert master_key_fd is not None
    return load_master_key_from_fd(master_key_fd)



def load_master_key_from_credential_path(path: str, *, allow_dev_key: bool = False) -> bytes:
    resolved = Path(path).expanduser().resolve()
    if not _is_allowed_platform_credential_path(resolved) and not (
        allow_dev_key and _is_allowed_dev_credential_path(resolved)
    ):
        raise RuntimeVaultMasterKeySourceError(
            "runtime vault master key files must come from platform-managed credential paths"
        )
    try:
        data = resolved.read_bytes()
    except OSError as exc:
        raise RuntimeVaultMasterKeySourceError(
            f"failed to read runtime vault master key file {resolved}"
        ) from exc
    try:
        return load_runtime_vault_master_key(data)
    except ValueError as exc:
        raise RuntimeVaultMasterKeySourceError(str(exc)) from exc



def load_master_key_from_fd(fd: int) -> bytes:
    if not _is_allowed_platform_credential_fd(fd):
        raise RuntimeVaultMasterKeySourceError(
            f"runtime vault master key fd {fd} must point to a platform-managed credential file"
        )
    try:
        with os.fdopen(os.dup(fd), "rb") as handle:
            data = handle.read()
    except OSError as exc:
        raise RuntimeVaultMasterKeySourceError(
            f"failed to read runtime vault master key fd {fd}"
        ) from exc
    try:
        os.set_inheritable(fd, False)
    except OSError as exc:
        raise RuntimeVaultMasterKeySourceError(
            f"failed to seal runtime vault master key fd {fd} before exec"
        ) from exc
    try:
        return load_runtime_vault_master_key(data)
    except ValueError as exc:
        raise RuntimeVaultMasterKeySourceError(str(exc)) from exc


def _is_allowed_platform_credential_fd(fd: int) -> bool:
    try:
        if not os.get_inheritable(fd):
            return False
        if fd not in _declared_inherited_fds():
            return False
        target = _resolve_fd_target(fd)
    except OSError:
        return False
    return _is_allowed_platform_credential_path(target)


def _resolve_fd_target(fd: int) -> Path:
    try:
        return Path(os.readlink(f"/proc/self/fd/{fd}")).resolve()
    except OSError:
        pass

    try:
        import fcntl

        f_getpath = getattr(fcntl, "F_GETPATH", None)
        if f_getpath is None:
            raise OSError("F_GETPATH is unavailable")
        raw_path = fcntl.fcntl(fd, f_getpath, b"\0" * 1024)
    except (ImportError, OSError):
        raise OSError(f"failed to resolve runtime vault master key fd {fd}") from None

    target = raw_path.split(b"\0", 1)[0].decode()
    if not target:
        raise OSError(f"failed to resolve runtime vault master key fd {fd}")
    return Path(target).resolve()



def _declared_inherited_fds() -> set[int]:
    raw = os.environ.get(INHERITED_FDS_ENV, "")
    declared: set[int] = set()
    for item in raw.split(","):
        stripped = item.strip()
        if not stripped:
            continue
        try:
            declared.add(int(stripped))
        except ValueError:
            return set()
    return declared



def _is_allowed_platform_credential_path(path: Path) -> bool:
    normalized = path.as_posix()
    return any(normalized.startswith(prefix) for prefix in ALLOWED_PLATFORM_MASTER_KEY_DIRS)


def dev_only_master_key_dir() -> Path:
    return Path.home() / DEV_ONLY_MASTER_KEY_SUBDIR


def dev_only_master_key_path() -> Path:
    return dev_only_master_key_dir() / DEV_ONLY_MASTER_KEY_FILE_NAME


def resolve_master_key_file(
    *, master_key_file: str | None, master_key_fd: int | None, dev_key: bool
) -> str | None:
    """Default to the dev master key path when dev_key is set and no source was given."""
    if dev_key and master_key_file is None and master_key_fd is None:
        return str(dev_only_master_key_path())
    return master_key_file


def dev_only_master_key_dirs() -> tuple[str, ...]:
    return (f"{dev_only_master_key_dir().resolve().as_posix()}/",)


def _is_allowed_dev_credential_path(path: Path) -> bool:
    normalized = path.as_posix()
    return any(normalized.startswith(prefix) for prefix in dev_only_master_key_dirs())
