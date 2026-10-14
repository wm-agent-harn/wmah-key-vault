"""Harness for the wmah-secret-run tests on two real Redis nodes and the real journald (kv#81).

`pair` is a master and its replica in docker; `vault` adds a throwaway dev key and a secret
written on the master and already replicated. A runner is the installed console script, run
the way the Prefect job runner runs it: candidates in WM_RUNTIME_VAULT_REDIS_URL, the dev key,
a manifest, a target command. `journal` proves journald hands this user back a syslog record
before any test trusts its silence; without it those tests skip unless WMAH_REQUIRE_JOURNAL=1.

Needs no admin extra, so the `uv run --exact` lane runs these too.
"""

from __future__ import annotations

import asyncio
import json
import os
import secrets
import shutil
import subprocess
import sys
import syslog
import threading
import time
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest
import redis.asyncio as redis

from tests.integration._docker_lane import (
    REQUIRE_JOURNAL_ENV,
    REQUIRE_REDIS_ENV,
    lane_unavailable,
    require_docker,
)
from tests.integration.test_real_redis_contracts import REDIS_IMAGE, _wait_for_redis_ready
from wm_runtime_vault.bootstrap import BATCH_BOOTSTRAP_PRINCIPAL_ENV, RUNNER_PROVENANCE_ENV
from wm_runtime_vault.cli_run import build_parser
from wm_runtime_vault.master_key import DEV_ONLY_MASTER_KEY_FILE_NAME, DEV_ONLY_MASTER_KEY_SUBDIR
from wm_runtime_vault.redis_client import REDIS_URL_ENV
from wm_runtime_vault.store import RuntimeVaultStore, vault_audit_stream_key

KEY_PREFIX = "wmahtest"
SECRET_PATH = "dev/wmah-retry/RETRY_TOKEN"
SECRET_VALUE = "CANARY-retry-value"
BATCH_USER = "rv_batch"
# Test-only credential, generated for these tests and used nowhere else.
BATCH_PASSWORD = "rv_batch_retry_local_pw"
ACL_LINES = [
    "user default off",
    # What the shared dev Redis grants its users (README, "What the Redis ACLs do and do not
    # constrain"); ROLE, REPLICAOF and the replication link between the nodes all need it.
    f"user {BATCH_USER} on >{BATCH_PASSWORD} ~* &* +@all",
]
# What the runner prints on stderr between passes: the event name is the whole line, because
# nothing configures logging in the CLI and the record reaches stderr through logging's
# last-resort handler, which formats a record as its message alone.
RETRY_EVENT = "runtime_vault_runner_redis_master_retry"
SYSLOG_IDENT = build_parser().prog
CANARY_IDENT = "wmah-kv-journal-canary"
RUN_TIMEOUT_SECONDS = 60.0
SYNC_TIMEOUT_SECONDS = 30.0
JOURNAL_WAIT_SECONDS = 10.0
JOURNAL_POLL_SECONDS = 0.2


def docker(*args: str, check: bool = False) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["docker", *args], capture_output=True, text=True, check=check)


def _start_node(config_dir: Path, extra_conf: list[str] | None = None) -> str:
    config_dir.mkdir(parents=True)
    (config_dir / "redis.conf").write_text(
        "\n".join(
            [
                "port 6379",
                "bind 0.0.0.0",
                "protected-mode no",
                "aclfile /usr/local/etc/redis/users.acl",
                f"masteruser {BATCH_USER}",
                f"masterauth {BATCH_PASSWORD}",
                *(extra_conf or []),
            ]
        ),
        encoding="utf-8",
    )
    (config_dir / "users.acl").write_text("\n".join(ACL_LINES), encoding="utf-8")
    # `-p 127.0.0.1::6379`: docker picks a free host port, so concurrent runs never collide.
    result = docker(
        "run", "--rm", "-d", "-p", "127.0.0.1::6379",
        "-v", f"{config_dir}:/usr/local/etc/redis:ro",
        REDIS_IMAGE, "redis-server", "/usr/local/etc/redis/redis.conf",
    )
    if result.returncode != 0:
        lane_unavailable(
            f"failed to start a Redis container: {result.stderr.strip()}",
            require_env=REQUIRE_REDIS_ENV,
        )
    return result.stdout.strip()


def _describe(container_id: str) -> dict[str, str]:
    port = docker("port", container_id, "6379/tcp", check=True).stdout.strip().rsplit(":", 1)[1]
    ip = docker(
        "inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
        container_id, check=True,
    ).stdout.strip()
    assert ip, "the container has no bridge IP"
    return {
        "id": container_id,
        "ip": ip,
        "port": port,
        "url": f"redis://{BATCH_USER}:{BATCH_PASSWORD}@127.0.0.1:{port}/0",
    }


@pytest.fixture
def pair(tmp_path: Path) -> Iterator[dict[str, dict[str, str]]]:
    """`first` is the master, `second` its replica, both with the runner's ACL user."""
    require_docker(require_env=REQUIRE_REDIS_ENV, purpose="the wmah-secret-run tests")
    started: list[str] = []
    try:
        first = _start_node(tmp_path / "first")
        started.append(first)
        first_ip = _describe(first)["ip"]
        second = _start_node(tmp_path / "second", [f"replicaof {first_ip} 6379"])
        started.append(second)
        nodes = {"first": _describe(first), "second": _describe(second)}
        for node in nodes.values():
            _wait_for_redis_ready(node["url"])
        yield nodes
    finally:
        for container_id in started:
            # A paused container cannot be removed until it is unpaused.
            docker("unpause", container_id)
            docker("rm", "-f", "-v", container_id)


async def command(node: dict[str, str], *args: str) -> Any:
    client = redis.from_url(node["url"], decode_responses=True)
    try:
        return await client.execute_command(*args)
    finally:
        await client.aclose()


def role_calls(node: dict[str, str]) -> int:
    async def read() -> int:
        client = redis.from_url(node["url"], decode_responses=True)
        try:
            stats = await client.info("commandstats")
        finally:
            await client.aclose()
        return int(stats.get("cmdstat_role", {}).get("calls", 0))

    return asyncio.run(read())


def reset_stats(*nodes: dict[str, str]) -> None:
    for node in nodes:
        asyncio.run(command(node, "CONFIG", "RESETSTAT"))


def audit_entries(node: dict[str, str]) -> list[dict[str, str]]:
    async def read() -> list[dict[str, str]]:
        client = redis.from_url(node["url"], decode_responses=True)
        try:
            return [fields for _id, fields in await client.xrange(vault_audit_stream_key(KEY_PREFIX))]
        finally:
            await client.aclose()

    return asyncio.run(read())


@dataclass(frozen=True)
class RunnerVault:
    nodes: dict[str, dict[str, str]]
    home: Path
    key_path: Path
    master_key: bytes
    manifest: Path

    @property
    def urls(self) -> list[str]:
        return [self.nodes["first"]["url"], self.nodes["second"]["url"]]

    def env(self, extra: Mapping[str, str] | None = None) -> dict[str, str]:
        # Nothing of this host's own WM_RUNTIME_VAULT_* settings leaks in: the probe timeout
        # in particular stays at its default, which is what the retry constants assume.
        env = {key: value for key, value in os.environ.items() if not key.startswith("WM_RUNTIME_VAULT_")}
        env.update(
            {
                "HOME": str(self.home),
                REDIS_URL_ENV: " ".join(self.urls),
                RUNNER_PROVENANCE_ENV: "batch_bootstrap",
                BATCH_BOOTSTRAP_PRINCIPAL_ENV: BATCH_USER,
            }
        )
        env.update(extra or {})
        return env

    def argv(
        self,
        *,
        manifest: str | bytes | Path | None = None,
        redis_urls: Sequence[str] = (),
    ) -> list[str | bytes]:
        flags: list[str | bytes] = []
        for url in redis_urls:
            flags += ["--redis-url", url]
        return [
            str(Path(sys.executable).with_name("wmah-secret-run")),
            *flags,
            "--dev-key",
            "--redis-key-prefix", KEY_PREFIX,
            "--manifest", manifest if isinstance(manifest, bytes) else str(manifest or self.manifest),
            "--",
            sys.executable, "-c", "import os, sys; sys.stdout.write(os.environ['RETRY_TOKEN'])",
        ]


@pytest.fixture
def vault(pair: dict[str, dict[str, str]], tmp_path: Path) -> RunnerVault:
    """A throwaway dev key, the secret written on `first` and already replicated to `second`."""
    home = tmp_path / "home"
    key_dir = home / DEV_ONLY_MASTER_KEY_SUBDIR
    key_dir.mkdir(parents=True, mode=0o700)
    key_path = key_dir / DEV_ONLY_MASTER_KEY_FILE_NAME
    master_key = secrets.token_bytes(32)
    key_path.write_bytes(master_key)
    key_path.chmod(0o600)
    manifest = tmp_path / "retry.manifest.yaml"
    manifest.write_text(f"RETRY_TOKEN:\n  path: {SECRET_PATH}\n", encoding="utf-8")

    async def seed() -> None:
        writer = redis.from_url(pair["first"]["url"], decode_responses=True)
        replica = redis.from_url(pair["second"]["url"], decode_responses=True)
        try:
            store = RuntimeVaultStore(writer, key_prefix=KEY_PREFIX, master_key=master_key)
            await store.write_secret(
                path=SECRET_PATH,
                value=SECRET_VALUE,
                env="dev",
                service="wmah-retry",
                secret_name="RETRY_TOKEN",
                version="rv_retry_v1",
                activate=True,
            )
            deadline = time.monotonic() + SYNC_TIMEOUT_SECONDS
            while not await replica.sismember(store.all_paths_key, SECRET_PATH):
                assert time.monotonic() < deadline, "the replica never synced the seeded secret"
                await asyncio.sleep(0.2)
        finally:
            await writer.aclose()
            await replica.aclose()

    asyncio.run(seed())
    return RunnerVault(nodes=pair, home=home, key_path=key_path, master_key=master_key, manifest=manifest)


class RunnerProcess:
    """One wmah-secret-run, its stderr read line by line as it is written."""

    def __init__(self, argv: Sequence[str | bytes], env: Mapping[str, str]) -> None:
        self.started_at = time.time()
        self._started = time.monotonic()
        self.proc = subprocess.Popen(
            list(argv),
            env=dict(env),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.stderr_lines: list[str] = []
        self._retry_announced = threading.Event()
        self._reader = threading.Thread(target=self._drain_stderr, daemon=True)
        self._reader.start()

    def _drain_stderr(self) -> None:
        assert self.proc.stderr is not None
        for raw in self.proc.stderr:
            line = raw.rstrip("\n")
            self.stderr_lines.append(line)
            if line == RETRY_EVENT:
                self._retry_announced.set()

    @property
    def stderr(self) -> str:
        return "\n".join(self.stderr_lines)

    def wait_for_first_retry(self) -> bool:
        """True once the runner announces a retry; False if it exits or stalls first."""
        deadline = time.monotonic() + RUN_TIMEOUT_SECONDS
        while time.monotonic() < deadline:
            if self._retry_announced.wait(timeout=0.05):
                return True
            if self.proc.poll() is not None:
                self._reader.join(timeout=5)
                return self._retry_announced.is_set()
        return False

    def finish(self) -> tuple[int, str, float]:
        try:
            returncode = self.proc.wait(timeout=RUN_TIMEOUT_SECONDS)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
            raise AssertionError(f"wmah-secret-run did not exit in {RUN_TIMEOUT_SECONDS}s")
        elapsed = time.monotonic() - self._started
        assert self.proc.stdout is not None
        stdout = self.proc.stdout.read()
        self.proc.stdout.close()
        self._reader.join(timeout=5)
        assert not self._reader.is_alive(), "stderr was still open after the runner exited"
        return returncode, stdout, elapsed


def journal_records(pid: int, ident: str, *, since: float) -> list[tuple[str, str]]:
    """(MESSAGE, PRIORITY) of every record `pid` sent under `ident`, waiting for the first."""
    deadline = time.monotonic() + JOURNAL_WAIT_SECONDS
    while True:
        result = subprocess.run(
            [
                "journalctl", "--no-pager", "--output=json",
                f"--since=@{int(since) - 1}",
                f"_PID={pid}", f"SYSLOG_IDENTIFIER={ident}",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        records = [json.loads(line) for line in result.stdout.splitlines() if line.strip()]
        if records or time.monotonic() >= deadline:
            return [(record["MESSAGE"], record["PRIORITY"]) for record in records]
        time.sleep(JOURNAL_POLL_SECONDS)


@pytest.fixture
def journal() -> None:
    """Prove journald hands this user back a syslog record before trusting its silence.

    A journal this user cannot read returns nothing, which is exactly what a runner that
    never sent its record looks like. The canary goes through the same `syslog` call the
    runner makes, so a missing canary means the journal, not the runner.
    """
    if shutil.which("journalctl") is None:
        lane_unavailable(
            "journalctl is required to read wmah-secret-run's failure record",
            require_env=REQUIRE_JOURNAL_ENV,
        )
    marker = f"journal canary {secrets.token_hex(8)}"
    sent_at = time.time()
    syslog.openlog(CANARY_IDENT, syslog.LOG_PID, syslog.LOG_USER)
    try:
        syslog.syslog(syslog.LOG_INFO, marker)
    finally:
        syslog.closelog()
    if marker not in [message for message, _ in journal_records(os.getpid(), CANARY_IDENT, since=sent_at)]:
        lane_unavailable(
            "journald did not return this process's own syslog record "
            "(no journald, or a journal this user cannot read)",
            require_env=REQUIRE_JOURNAL_ENV,
        )
