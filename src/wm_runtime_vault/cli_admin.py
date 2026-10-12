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
from wm_runtime_vault.manifest import RuntimeVaultRunnerError, load_runtime_vault_manifest
from wm_runtime_vault.master_key import (
    RuntimeVaultMasterKeySourceError,
    load_master_key,
    resolve_master_key_file,
)
from wm_runtime_vault.models import RuntimeVaultError
from wm_runtime_vault.redis_client import (
    REDIS_URL_ENV,
    open_vault_redis_client,
    redis_urls_from_env,
)
from wm_runtime_vault.store import (
    RuntimeVaultStore,
    canonical_runtime_vault_field,
    canonical_runtime_vault_prefix,
    canonical_runtime_vault_path,
)


# Commands that only read metadata (paths, versions, activation pointers) and never
# decrypt. They may run without a master key so an operator can be given read-only
# visibility without the ability to reveal any secret value.
METADATA_ONLY_COMMANDS = frozenset({"list", "inspect"})


def _command_label(args: argparse.Namespace) -> str:
    """Human-facing command name for error messages ('env check', not 'env')."""
    if args.command == "env":
        return f"env {args.env_command}"
    return str(args.command)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="wmah-secret")
    parser.add_argument(
        "--redis-url",
        action="append",
        metavar="URL",
        help="Redis endpoint; repeat for HA 2-node candidates. A confirmed replica "
        "fails before vault access; probe failure or an unknown role warns and "
        "continues. With several candidates, exactly one reporting master is "
        "required. When omitted, candidates come from " + REDIS_URL_ENV + " "
        "(whitespace-separated), keeping the Redis password out of process "
        "argv; an explicit flag takes precedence.",
    )
    parser.add_argument(
        "--redis-key-prefix",
        help="Redis key namespace for this vault: secret versions, activation "
        "pointers, and the audit stream all live under it. No default, and every "
        "caller must supply the same value — a mismatched prefix is not an error, "
        "it addresses a different namespace and reads back as an empty vault. "
        "Canonical deployed value: wmah (see README, 'Redis key prefix').",
    )
    parser.add_argument("--master-key-file")
    parser.add_argument("--master-key-fd", type=int)
    parser.add_argument("--allow-dev-key", action="store_true")
    parser.add_argument(
        "--dev-key",
        action="store_true",
        help="Use the dev-only master key at ~/.wmah-key-vault/master.key "
        "(implies --allow-dev-key; dev/MVP only, never production).",
    )
    parser.add_argument(
        "--actor",
        help="Actor recorded in write/activate/deactivate/delete audit events; "
        "defaults to the Redis ACL WHOAMI principal.",
    )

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

    deactivate_parser = subparsers.add_parser(
        "deactivate",
        help="Remove the path's activation pointer; versions stay. Jobs that read the "
        "path fail from their next start; turn it back on with activate.",
    )
    deactivate_parser.add_argument("path")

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

    env_parser = subparsers.add_parser("env", help="Manifest env-contract commands.")
    env_subparsers = env_parser.add_subparsers(dest="env_command", required=True)

    env_validate_parser = env_subparsers.add_parser(
        "validate",
        help="Statically validate a runtime vault manifest; no Redis connection needed.",
    )
    env_validate_parser.add_argument("manifest_path")

    env_check_parser = env_subparsers.add_parser(
        "check",
        help="Check that every required secret binding in a manifest resolves in the vault.",
    )
    env_check_parser.add_argument("manifest_path")
    env_check_parser.add_argument(
        "--env",
        help="Expected env segment; binding paths outside this env are reported as failures.",
    )

    return parser


async def run_command(args: argparse.Namespace) -> dict[str, Any]:
    if args.command == "env" and args.env_command == "validate":
        return _run_env_validate(args)
    # Read here, past `env validate`, so a malformed variable only stops the commands
    # that would connect with it — and is reported like every other refusal below.
    if not args.redis_url:
        args.redis_url = redis_urls_from_env()
    if not args.redis_url or not args.redis_key_prefix:
        raise ValueError("--redis-url and --redis-key-prefix are required for this command")
    # Three-way split on how many master-key sources were supplied:
    #   >=1  -> unchanged path; load_master_key still rejects two sources
    #   0 + metadata-only command -> run without a key (no decryption is reachable)
    #   0 + anything else -> fail naming the command, not the source count
    # `env check` lands in the third branch: args.command is "env", not "check".
    has_key_source = bool(args.master_key_file or args.master_key_fd is not None or args.dev_key)
    metadata_only = args.command in METADATA_ONLY_COMMANDS
    if not has_key_source and not metadata_only:
        raise ValueError(
            f"'{_command_label(args)}' requires a master key: "
            "pass --dev-key, --master-key-file, or --master-key-fd"
        )
    redis_client = await open_vault_redis_client(
        args.redis_url,
        redis_client_factory=lambda url: redis.from_url(url, decode_responses=True),
    )
    try:
        master_key = (
            load_master_key(
                master_key_file=resolve_master_key_file(
                    master_key_file=args.master_key_file,
                    master_key_fd=args.master_key_fd,
                    dev_key=args.dev_key,
                ),
                master_key_fd=args.master_key_fd,
                allow_dev_key=args.allow_dev_key or args.dev_key,
            )
            if has_key_source
            else None
        )
        store = RuntimeVaultStore(
            redis_client,
            key_prefix=args.redis_key_prefix,
            master_key=master_key,
        )
        if args.command == "write":
            return await _run_write(store, args, await _resolve_actor(redis_client, args))
        if args.command == "activate":
            return await _run_activate(store, args, await _resolve_actor(redis_client, args))
        if args.command == "deactivate":
            return await _run_deactivate(store, args, await _resolve_actor(redis_client, args))
        if args.command == "get":
            return await _run_get(store, args)
        if args.command == "list":
            return await _run_list(store, args)
        if args.command == "delete":
            return await _run_delete(store, args, await _resolve_actor(redis_client, args))
        if args.command == "env":
            return await _run_env_check(store, args)
        return await _run_inspect(store, args)
    finally:
        close_result = redis_client.aclose()
        if isawaitable(close_result):
            await close_result


async def _run_write(store: RuntimeVaultStore, args: argparse.Namespace, actor: str) -> dict[str, Any]:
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
        actor=actor,
    )
    return {"path": path, "secret_version": asdict(secret_version)}


async def _run_activate(store: RuntimeVaultStore, args: argparse.Namespace, actor: str) -> dict[str, Any]:
    path, env, service, secret_name = _split_path(args.path)
    activation = await store.set_active_version(
        env=env,
        service=service,
        secret_name=secret_name,
        version=args.version,
        actor=actor,
    )
    return {"path": path, "activation": asdict(activation)}


async def _run_deactivate(store: RuntimeVaultStore, args: argparse.Namespace, actor: str) -> dict[str, Any]:
    path, _, _, _ = _split_path(args.path)
    return asdict(await store.deactivate_secret(path, actor=actor))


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


async def _run_delete(store: RuntimeVaultStore, args: argparse.Namespace, actor: str) -> dict[str, Any]:
    path, _, _, _ = _split_path(args.path)
    return asdict(await store.delete_secret(path, actor=actor))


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



def _run_env_validate(args: argparse.Namespace) -> dict[str, Any]:
    manifest = load_runtime_vault_manifest(args.manifest_path)
    return {
        "manifest": args.manifest_path,
        "ok": True,
        "bindings": [
            {
                "env_var": binding.env_var,
                "path": binding.path,
                "secret": binding.secret,
                "required": binding.required,
                "version": binding.version,
                "remove": binding.remove,
            }
            for binding in manifest.bindings
        ],
    }


async def _run_env_check(store: RuntimeVaultStore, args: argparse.Namespace) -> dict[str, Any]:
    expected_env = (
        canonical_runtime_vault_field(args.env, field_name="env") if args.env is not None else None
    )
    manifest = load_runtime_vault_manifest(args.manifest_path, env=expected_env)
    checked_secret = 0
    checked_non_secret = 0
    declared_removed = 0
    skipped_optional = 0
    failures: list[dict[str, Any]] = []
    for binding in manifest.bindings:
        # Removal bindings carry secret=False, so they must be counted before the
        # non-secret branch or "we inject a fixed value" and "we take the var away"
        # collapse into one number. Named `declared_` rather than `checked_` because
        # nothing is probed here: unlike a secret binding there is no vault state to
        # resolve, so this is a count of manifest lines.
        if binding.remove:
            declared_removed += 1
            continue
        if not binding.secret:
            checked_non_secret += 1
            continue
        if not binding.required:
            skipped_optional += 1
            continue
        checked_secret += 1
        if binding.path is None:
            failures.append(
                {"env_var": binding.env_var, "path": None, "reason": "required_secret_without_path"}
            )
            continue
        if expected_env is not None and binding.path.split("/", 1)[0] != expected_env:
            failures.append(
                {"env_var": binding.env_var, "path": binding.path, "reason": "env_mismatch"}
            )
            continue
        status = await store.resolution_status(binding.path, binding.version)
        if status != "ok":
            failures.append(
                {"env_var": binding.env_var, "path": binding.path, "reason": status}
            )
    return {
        "manifest": args.manifest_path,
        "env": expected_env,
        "ok": not failures,
        "checked_secret": checked_secret,
        "checked_non_secret": checked_non_secret,
        "declared_removed": declared_removed,
        "skipped_optional": skipped_optional,
        "failures": failures,
    }


def _split_path(path: str) -> tuple[str, str, str, str]:
    canonical_path = canonical_runtime_vault_path(path)
    env, service, secret_name = canonical_path.split("/", 2)
    return canonical_path, env, service, secret_name



async def _resolve_actor(redis_client: Any, args: argparse.Namespace) -> str:
    if args.actor is not None:
        actor = args.actor.strip()
        if not actor:
            raise ValueError("--actor must not be empty")
        return actor
    if not callable(getattr(redis_client, "acl_whoami", None)):
        raise ValueError("redis client must support ACL WHOAMI to derive the actor; pass --actor")
    principal = await redis_client.acl_whoami()
    actor = principal.decode("utf-8").strip() if isinstance(principal, bytes) else str(principal).strip()
    if not actor:
        raise ValueError("could not derive a non-empty actor from ACL WHOAMI; pass --actor")
    return actor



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
    except (RuntimeVaultError, RuntimeVaultMasterKeySourceError, RuntimeVaultRunnerError, ValueError) as exc:
        raise SystemExit(str(exc)) from exc
    print(json.dumps(payload, indent=2, sort_keys=True))
    return 0 if payload.get("ok", True) else 1
