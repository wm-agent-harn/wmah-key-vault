from __future__ import annotations

import argparse

from wm_runtime_vault.bootstrap import run_runtime_vault_command
from wm_runtime_vault.manifest import RuntimeVaultRunnerError
from wm_runtime_vault.master_key import resolve_master_key_file
from wm_runtime_vault.models import RuntimeVaultError
from wm_runtime_vault.redis_client import (
    REDIS_URL_ENV,
    RuntimeVaultRedisUrlError,
    redis_urls_from_env,
)



def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="wmah-secret-run")
    parser.add_argument(
        "--redis-url",
        action="append",
        metavar="URL",
        help="Redis endpoint; repeat for HA 2-node candidates. A confirmed replica "
        "fails before vault access; probe failure or an unknown role warns and "
        "continues. With several candidates, exactly one reporting master is "
        "required. When omitted, candidates come from "
        + REDIS_URL_ENV + " (whitespace-separated), keeping the Redis password "
        "out of process argv; an explicit flag takes precedence.",
    )
    parser.add_argument(
        "--redis-key-prefix",
        required=True,
        help="Redis key namespace for this vault: secret versions, activation "
        "pointers, and the audit stream all live under it. No default, and every "
        "caller must supply the same value — a mismatched prefix is not an error, "
        "it addresses a different namespace and reads back as an empty vault. "
        "Canonical deployed value: wmah (see README, 'Redis key prefix').",
    )
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--master-key-file")
    parser.add_argument("--master-key-fd", type=int)
    parser.add_argument("--allow-dev-key", action="store_true")
    parser.add_argument(
        "--dev-key",
        action="store_true",
        help="Use the dev-only master key at ~/.wmah-key-vault/master.key "
        "(implies --allow-dev-key; dev/MVP only, never production).",
    )
    parser.add_argument("--env")
    parser.add_argument("--allow-env-fallback", action="store_true")
    parser.add_argument("command", nargs=argparse.REMAINDER)
    return parser


def _normalized_command(command: list[str]) -> list[str]:
    normalized = list(command)
    if normalized and normalized[0] == "--":
        normalized = normalized[1:]
    if not normalized:
        raise RuntimeVaultRunnerError("target command is required after '--'")
    return normalized


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if not args.redis_url:
        try:
            args.redis_url = redis_urls_from_env()
        except RuntimeVaultRedisUrlError as exc:
            parser.error(str(exc))
    if not args.redis_url:
        parser.error("the following arguments are required: --redis-url")
    try:
        run_runtime_vault_command(
            redis_url=args.redis_url,
            redis_key_prefix=args.redis_key_prefix,
            manifest_path=args.manifest,
            argv=_normalized_command(args.command),
            master_key_file=resolve_master_key_file(
                master_key_file=args.master_key_file,
                master_key_fd=args.master_key_fd,
                dev_key=args.dev_key,
            ),
            master_key_fd=args.master_key_fd,
            allow_dev_key=args.allow_dev_key or args.dev_key,
            env=args.env,
            allow_env_fallback=args.allow_env_fallback,
        )
    except (RuntimeVaultRunnerError, RuntimeVaultError, ValueError) as exc:
        raise SystemExit(str(exc)) from exc
    return 0
