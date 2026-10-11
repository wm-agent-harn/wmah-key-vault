from __future__ import annotations

import argparse
import syslog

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
        _report_to_system_log(parser.prog, str(exc))
        raise SystemExit(str(exc)) from exc
    return 0


def _report_to_system_log(ident: str, message: str) -> None:
    """Send the reason this run is about to exit with to the system log too (kv#81).

    stderr alone is lost where it matters most: under Prefect the job runner captures this
    process's stdout and stderr and keeps only their byte counts (wmah-data
    prefect_job_runner.run_job_subprocess, ADR-0001 D4-e), so a run that died here left an
    exit code and nothing else. journald files a syslog record under the unit whose cgroup
    sent it — there, the Prefect worker's — next to the flow's own "exited 1" line; query
    it by SYSLOG_IDENTIFIER=<ident>. The text is the one stderr carries, which a unit
    running this CLI directly already writes to its journal, so that case sees it twice.

    Only this process's own reason can reach here, never the command's output: main()
    calls this only when run_runtime_vault_command raised, which is before execve — after
    execve the image is the command's and no code of this package runs in the process.

    It must not change the outcome. With no syslog socket libc drops the record silently.
    The call itself raises on two kinds of text, both measured: a lone surrogate
    (UnicodeEncodeError — argv decodes with surrogateescape, so a --manifest path can carry
    one) and NUL (ValueError). Either would replace the exit with a traceback, so both are
    escaped here instead of caught. A surrogate then reads in the record exactly as stderr
    prints it, which also escapes it with a backslash.
    """
    record = message.encode("utf-8", "backslashreplace").decode("utf-8").replace("\x00", "\\x00")
    syslog.openlog(ident, syslog.LOG_PID, syslog.LOG_USER)
    try:
        syslog.syslog(syslog.LOG_ERR, record)
    finally:
        syslog.closelog()
