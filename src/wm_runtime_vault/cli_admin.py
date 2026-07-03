from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from dataclasses import asdict
from inspect import isawaitable
from typing import Any

import redis.asyncio as redis

from wm_runtime_vault.crypto import DEFAULT_RUNTIME_VAULT_KEY_ID
from wm_runtime_vault.master_key import RuntimeVaultMasterKeySourceError, load_master_key
from wm_runtime_vault.models import RuntimeVaultError
from wm_runtime_vault.store import (
    RuntimeVaultStore,
    canonical_runtime_vault_prefix,
    canonical_runtime_vault_path,
)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="wm-secret")
    parser.add_argument("--redis-url", required=True)
    parser.add_argument("--redis-key-prefix", required=True)
    parser.add_argument("--master-key-file")
    parser.add_argument("--master-key-fd", type=int)

    subparsers = parser.add_subparsers(dest="command", required=True)

    write_parser = subparsers.add_parser("write")
    write_parser.add_argument("path")
    write_parser.add_argument("--version")
    write_parser.add_argument("--key-id", default=DEFAULT_RUNTIME_VAULT_KEY_ID)
    write_parser.add_argument("--activate", action="store_true")
    value_group = write_parser.add_mutually_exclusive_group(required=True)
    value_group.add_argument("--value-stdin", action="store_true")
    value_group.add_argument("--value-env")

    activate_parser = subparsers.add_parser("activate")
    activate_parser.add_argument("path")
    activate_parser.add_argument("--version", required=True)

    get_parser = subparsers.add_parser(
        "get",
        help="Return plaintext secret data; avoid piping this output to shared logs.",
    )
    get_parser.add_argument("path")
    get_parser.add_argument("--version")

    list_parser = subparsers.add_parser("list")
    list_parser.add_argument("prefix")

    delete_parser = subparsers.add_parser("delete")
    delete_parser.add_argument("path")

    inspect_parser = subparsers.add_parser("inspect")
    inspect_parser.add_argument("path")

    return parser


async def run_command(args: argparse.Namespace) -> dict[str, Any]:
    redis_client = redis.from_url(args.redis_url, decode_responses=True)
    try:
        master_key = load_master_key(
            master_key_file=args.master_key_file,
            master_key_fd=args.master_key_fd,
        )
        store = RuntimeVaultStore(
            redis_client,
            key_prefix=args.redis_key_prefix,
            master_key=master_key,
        )
        if args.command == "write":
            return await _run_write(store, args)
        if args.command == "activate":
            return await _run_activate(store, args)
        if args.command == "get":
            return await _run_get(store, args)
        if args.command == "list":
            return await _run_list(store, args)
        if args.command == "delete":
            return await _run_delete(store, args)
        return await _run_inspect(store, args)
    finally:
        close_result = redis_client.aclose()
        if isawaitable(close_result):
            await close_result


async def _run_write(store: RuntimeVaultStore, args: argparse.Namespace) -> dict[str, Any]:
    path, env, service, secret_name = _split_path(args.path)
    secret_version = await store.write_secret(
        path=path,
        value=_resolve_secret_value(args),
        env=env,
        service=service,
        secret_name=secret_name,
        version=args.version,
        key_id=args.key_id,
        activate=args.activate,
    )
    return {"path": path, "secret_version": asdict(secret_version)}


async def _run_activate(store: RuntimeVaultStore, args: argparse.Namespace) -> dict[str, Any]:
    path, env, service, secret_name = _split_path(args.path)
    activation = await store.set_active_version(
        env=env,
        service=service,
        secret_name=secret_name,
        version=args.version,
    )
    return {"path": path, "activation": asdict(activation)}


async def _run_get(store: RuntimeVaultStore, args: argparse.Namespace) -> dict[str, Any]:
    path, _, _, _ = _split_path(args.path)
    if args.version:
        return asdict(await store.read_version(path, args.version))
    return asdict(await store.read_latest(path))


async def _run_list(store: RuntimeVaultStore, args: argparse.Namespace) -> dict[str, Any]:
    prefix = canonical_runtime_vault_prefix(args.prefix)
    return {
        "prefix": prefix,
        "paths": await store.list_paths(prefix),
    }


async def _run_delete(store: RuntimeVaultStore, args: argparse.Namespace) -> dict[str, Any]:
    path, _, _, _ = _split_path(args.path)
    return asdict(await store.delete_secret(path))


async def _run_inspect(store: RuntimeVaultStore, args: argparse.Namespace) -> dict[str, Any]:
    path, env, service, secret_name = _split_path(args.path)
    versions = await store.list_secret_versions(
        env=env,
        service=service,
        secret_name=secret_name,
    )
    activation = await store.get_activation(path)
    if not versions:
        raise ValueError("runtime vault secret not found")
    return {
        "path": path,
        "activation": asdict(activation) if activation is not None else None,
        "versions": [asdict(item) for item in versions],
    }



def _split_path(path: str) -> tuple[str, str, str, str]:
    canonical_path = canonical_runtime_vault_path(path)
    env, service, secret_name = canonical_path.split("/", 2)
    return canonical_path, env, service, secret_name



def _resolve_secret_value(args: argparse.Namespace) -> str:
    if args.value_stdin:
        value = sys.stdin.read()
        if value == "":
            raise ValueError("runtime vault secret value is required")
        return value
    assert args.value_env is not None
    value = os.environ.get(args.value_env)
    if value is None or value == "":
        raise ValueError(f"environment variable {args.value_env} is required")
    return value



def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        payload = asyncio.run(run_command(args))
    except (RuntimeVaultError, RuntimeVaultMasterKeySourceError, ValueError) as exc:
        raise SystemExit(str(exc)) from exc
    print(json.dumps(payload, indent=2, sort_keys=True))
    return 0
