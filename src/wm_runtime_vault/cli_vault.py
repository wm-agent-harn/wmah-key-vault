from __future__ import annotations

import argparse
import json
import os
import secrets
from typing import Any

from wm_runtime_vault.master_key import (
    RuntimeVaultMasterKeySourceError,
    dev_only_master_key_dir,
    dev_only_master_key_path,
    load_master_key_from_credential_path,
)

MASTER_KEY_BYTES = 32


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="wmah-vault")
    subparsers = parser.add_subparsers(dest="command", required=True)
    init_parser = subparsers.add_parser(
        "init",
        help=(
            "Generate a dev-only master key under ~/.wmah-key-vault/. "
            "wmah-secret and wmah-secret-run load this key only with an explicit dev opt-in "
            "(--dev-key, or --allow-dev-key with --master-key-file); it must never be used in production."
        ),
    )
    init_parser.add_argument(
        "--force",
        action="store_true",
        help="Overwrite an existing dev master key.",
    )
    return parser


def _run_init(args: argparse.Namespace) -> dict[str, Any]:
    key_dir = dev_only_master_key_dir()
    key_path = dev_only_master_key_path()
    # O_NOFOLLOW below only guards the final path component, so refuse a symlinked
    # dev directory up front — otherwise a pre-planted parent symlink could
    # redirect the generated key outside the dev directory.
    if key_dir.is_symlink():
        raise RuntimeVaultMasterKeySourceError(
            f"dev master key directory {key_dir} must not be a symlink"
        )
    key_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    key_dir.chmod(0o700)
    key_material = secrets.token_bytes(MASTER_KEY_BYTES)
    # Atomic, symlink-safe creation: O_EXCL makes the overwrite-refusal race-free,
    # O_NOFOLLOW refuses to write key material through a symlink at the key path.
    open_flags = os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW
    open_flags |= os.O_TRUNC if args.force else os.O_EXCL
    try:
        fd = os.open(key_path, open_flags, 0o600)
    except FileExistsError as exc:
        raise RuntimeVaultMasterKeySourceError(
            f"dev master key already exists at {key_path}; pass --force to overwrite"
        ) from exc
    except OSError as exc:
        raise RuntimeVaultMasterKeySourceError(
            f"failed to create dev master key at {key_path}: {exc}"
        ) from exc
    try:
        os.fchmod(fd, 0o600)
        os.write(fd, key_material)
    finally:
        os.close(fd)
    # Verify the key round-trips through the explicit dev opt-in gate only.
    loaded = load_master_key_from_credential_path(str(key_path), allow_dev_key=True)
    if loaded != key_material:
        raise RuntimeVaultMasterKeySourceError("generated dev master key failed verification")
    return {"path": str(key_path), "created": True}


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        payload = _run_init(args)
    except RuntimeVaultMasterKeySourceError as exc:
        raise SystemExit(str(exc)) from exc
    print(json.dumps(payload, indent=2, sort_keys=True))
    return 0
