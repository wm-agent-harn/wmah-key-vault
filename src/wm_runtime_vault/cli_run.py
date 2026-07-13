from __future__ import annotations

import argparse

from wm_runtime_vault.bootstrap import run_runtime_vault_command
from wm_runtime_vault.manifest import RuntimeVaultRunnerError
from wm_runtime_vault.master_key import dev_only_master_key_path
from wm_runtime_vault.models import RuntimeVaultError



def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="wm-secret-run")
    parser.add_argument("--redis-url", required=True)
    parser.add_argument("--redis-key-prefix", required=True)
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


def _resolve_master_key_file(args: argparse.Namespace) -> str | None:
    """Default to the dev master key path when --dev-key is set and no source was given."""
    if args.dev_key and args.master_key_file is None and args.master_key_fd is None:
        return str(dev_only_master_key_path())
    return args.master_key_file


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        run_runtime_vault_command(
            redis_url=args.redis_url,
            redis_key_prefix=args.redis_key_prefix,
            manifest_path=args.manifest,
            argv=_normalized_command(args.command),
            master_key_file=_resolve_master_key_file(args),
            master_key_fd=args.master_key_fd,
            allow_dev_key=args.allow_dev_key or args.dev_key,
            env=args.env,
            allow_env_fallback=args.allow_env_fallback,
        )
    except (RuntimeVaultRunnerError, RuntimeVaultError, ValueError) as exc:
        raise SystemExit(str(exc)) from exc
    return 0
