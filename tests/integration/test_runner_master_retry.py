"""wmah-secret-run's master selection under a transient fault, on two real Redis nodes (kv#81).

One probe pass that found no master used to end the run. On the 1-minute sinks the next
tick recovered; for a once-a-day job the next attempt is 24 hours away. A pass that finds no
master is now retried a bounded number of times, and two masters still fail at once.

Where a test watches a run recover or fail, the runner is the installed console script, run
the way the Prefect job runner runs it: candidates in WM_RUNTIME_VAULT_REDIS_URL, the dev key,
a manifest, a target command. A fault is held for the first pass and lifted only when the
runner announces its retry on stderr, so whether a test sees the fault does not depend on how
fast this host starts Python. The normal-path and budget tests call the bootstrap in-process,
where its duration and a constant can be measured and set directly.

A run that finally fails sends its reason to the system log as well as stderr, because
under Prefect stderr is captured and only its size is kept. The tests that read that record
back need journald and a journal this user can read; without either they skip, unless
WMAH_REQUIRE_JOURNAL=1.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import secrets
import shutil
import subprocess
import sys
import syslog
import threading
import time
from collections.abc import Iterator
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
from tests.integration._fake_redis import runner_env
from tests.integration.test_real_redis_contracts import REDIS_IMAGE, _wait_for_redis_ready
from wm_runtime_vault import bootstrap
from wm_runtime_vault.bootstrap import (
    BATCH_BOOTSTRAP_PRINCIPAL_ENV,
    REDIS_MASTER_RESOLUTION_ATTEMPTS,
    REDIS_MASTER_RESOLUTION_BUDGET_SECONDS,
    REDIS_MASTER_RETRY_DELAY_SECONDS,
    RUNNER_PROVENANCE_ENV,
    RuntimeVaultRunnerError,
    prepare_runtime_vault_command,
)
from wm_runtime_vault.cli_run import build_parser
from wm_runtime_vault.master_key import DEV_ONLY_MASTER_KEY_FILE_NAME, DEV_ONLY_MASTER_KEY_SUBDIR
from wm_runtime_vault.redis_client import REDIS_URL_ENV, mask_redis_url
from wm_runtime_vault.store import RuntimeVaultStore, vault_audit_stream_key

KEY_PREFIX = "wmahtest"
SECRET_PATH = "dev/wmah-retry/RETRY_TOKEN"
SECRET_VALUE = "CANARY-retry-value"
BATCH_USER = "rv_batch"
# Test-only credential, generated for this module and used nowhere else.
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


def _docker(*args: str, check: bool = False) -> subprocess.CompletedProcess[str]:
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
    result = _docker(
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
    port = _docker("port", container_id, "6379/tcp", check=True).stdout.strip().rsplit(":", 1)[1]
    ip = _docker(
        "inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
        container_id, check=True,
    ).stdout.strip()
    assert ip, "the container has no bridge IP"
    return {
        "id": container_id,
        "ip": ip,
        "url": f"redis://{BATCH_USER}:{BATCH_PASSWORD}@127.0.0.1:{port}/0",
    }


@pytest.fixture
def pair(tmp_path: Path) -> Iterator[dict[str, dict[str, str]]]:
    """`first` is the master, `second` its replica, both with the runner's ACL user."""
    require_docker(require_env=REQUIRE_REDIS_ENV, purpose="the runner master-retry tests")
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
            _docker("unpause", container_id)
            _docker("rm", "-f", container_id)


async def _command(node: dict[str, str], *args: str) -> Any:
    client = redis.from_url(node["url"], decode_responses=True)
    try:
        return await client.execute_command(*args)
    finally:
        await client.aclose()


def _role_calls(node: dict[str, str]) -> int:
    async def read() -> int:
        client = redis.from_url(node["url"], decode_responses=True)
        try:
            stats = await client.info("commandstats")
        finally:
            await client.aclose()
        return int(stats.get("cmdstat_role", {}).get("calls", 0))

    return asyncio.run(read())


def _reset_stats(*nodes: dict[str, str]) -> None:
    for node in nodes:
        asyncio.run(_command(node, "CONFIG", "RESETSTAT"))


def _audit_entries(node: dict[str, str]) -> list[dict[str, str]]:
    async def read() -> list[dict[str, str]]:
        client = redis.from_url(node["url"], decode_responses=True)
        try:
            return [fields for _id, fields in await client.xrange(vault_audit_stream_key(KEY_PREFIX))]
        finally:
            await client.aclose()

    return asyncio.run(read())


@dataclass(frozen=True)
class _Vault:
    nodes: dict[str, dict[str, str]]
    home: Path
    key_path: Path
    manifest: Path

    @property
    def urls(self) -> list[str]:
        return [self.nodes["first"]["url"], self.nodes["second"]["url"]]

    def runner_env(self) -> dict[str, str]:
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
        return env

    def runner_argv(self) -> list[str]:
        return [
            str(Path(sys.executable).with_name("wmah-secret-run")),
            "--dev-key",
            "--redis-key-prefix", KEY_PREFIX,
            "--manifest", str(self.manifest),
            "--",
            sys.executable, "-c", "import os, sys; sys.stdout.write(os.environ['RETRY_TOKEN'])",
        ]


@pytest.fixture
def vault(pair: dict[str, dict[str, str]], tmp_path: Path) -> _Vault:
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
    return _Vault(nodes=pair, home=home, key_path=key_path, manifest=manifest)


class _RunnerProcess:
    """The installed wmah-secret-run, its stderr read line by line as it is written."""

    def __init__(self, vault: _Vault) -> None:
        self.started_at = time.time()
        self._started = time.monotonic()
        self.proc = subprocess.Popen(
            vault.runner_argv(),
            env=vault.runner_env(),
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


def _hold_fault_for_first_pass(run: _RunnerProcess, lift: Any) -> float | None:
    """Lift the fault once the first pass has failed; the time lifting took, or None."""
    if not run.wait_for_first_retry():
        return None
    started = time.monotonic()
    lift()
    return time.monotonic() - started


def _assert_recovered(run: _RunnerProcess, lifted_in: float | None) -> None:
    returncode, stdout, _elapsed = run.finish()
    assert lifted_in is not None, f"the runner never announced a retry:\n{run.stderr}"
    # The fault has to be gone before the second pass starts, or a green or red here says
    # nothing about the retry.
    assert lifted_in < REDIS_MASTER_RETRY_DELAY_SECONDS, (
        f"inconclusive: lifting the fault took {lifted_in:.1f}s, longer than the "
        f"{REDIS_MASTER_RETRY_DELAY_SECONDS}s the runner waits before its next pass"
    )
    assert returncode == 0, run.stderr
    assert stdout == SECRET_VALUE
    assert run.stderr_lines.count(RETRY_EVENT) == 1, run.stderr


def _journal_records(pid: int, ident: str, *, since: float) -> list[tuple[str, str]]:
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
    if marker not in [message for message, _ in _journal_records(os.getpid(), CANARY_IDENT, since=sent_at)]:
        lane_unavailable(
            "journald did not return this process's own syslog record "
            "(no journald, or a journal this user cannot read)",
            require_env=REQUIRE_JOURNAL_ENV,
        )


def test_a_healthy_pair_is_selected_in_one_pass_with_no_wait(
    vault: _Vault, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    first, second = vault.nodes["first"], vault.nodes["second"]
    monkeypatch.setenv("HOME", str(vault.home))
    caplog.set_level(logging.WARNING, logger="wm_runtime_vault.audit")
    _reset_stats(first, second)

    started = time.monotonic()
    prepared = asyncio.run(
        prepare_runtime_vault_command(
            redis_url=vault.urls,
            redis_key_prefix=KEY_PREFIX,
            manifest_path=str(vault.manifest),
            argv=["true"],
            master_key_file=str(vault.key_path),
            allow_dev_key=True,
            base_env=runner_env(provenance="batch_bootstrap", batch_principal=BATCH_USER),
        )
    )
    elapsed = time.monotonic() - started

    assert prepared.env["RETRY_TOKEN"] == SECRET_VALUE
    assert [_role_calls(first), _role_calls(second)] == [1, 1]
    assert RETRY_EVENT not in [record.msg for record in caplog.records]
    # The whole bootstrap, local Redis included, against the delay a retry would add.
    assert elapsed < REDIS_MASTER_RETRY_DELAY_SECONDS, f"took {elapsed:.2f}s"


def test_a_master_that_stops_answering_for_one_pass_is_found_by_the_retry(
    vault: _Vault,
) -> None:
    first = vault.nodes["first"]
    # Frozen, the master still accepts the TCP connection and answers nothing: the probe runs
    # into its timeout, which is the measured shape of the sink failures.
    _docker("pause", first["id"], check=True)
    try:
        run = _RunnerProcess(vault)
        lifted_in = _hold_fault_for_first_pass(
            run, lambda: _docker("unpause", first["id"], check=True)
        )
    finally:
        _docker("unpause", first["id"])
    _assert_recovered(run, lifted_in)
    assert BATCH_PASSWORD not in run.stderr


def test_a_failover_caught_between_demotion_and_promotion_is_found_by_the_retry(
    vault: _Vault,
) -> None:
    first, second = vault.nodes["first"], vault.nodes["second"]
    # The old master is demoted first — replicating from a port nothing listens on, it answers
    # ROLE as a replica — and the new one is promoted only after the runner's first pass.
    asyncio.run(_command(first, "REPLICAOF", "127.0.0.1", "1"))
    before = len(_audit_entries(second))
    run = _RunnerProcess(vault)
    lifted_in = _hold_fault_for_first_pass(
        run, lambda: asyncio.run(_command(second, "REPLICAOF", "NO", "ONE"))
    )
    _assert_recovered(run, lifted_in)
    # Served by the promoted node: the runner's read is recorded on its audit stream.
    reads = [
        entry
        for entry in _audit_entries(second)[before:]
        if entry["event_type"] == "read_access" and entry.get("secret_path") == SECRET_PATH
    ]
    assert [entry.get("provenance") for entry in reads] == ["batch_bootstrap"]


def test_a_run_that_never_finds_a_master_stops_at_the_bound_and_says_why(
    vault: _Vault, journal: None
) -> None:
    first, second = vault.nodes["first"], vault.nodes["second"]
    asyncio.run(_command(first, "REPLICAOF", "127.0.0.1", "1"))
    _reset_stats(first, second)

    run = _RunnerProcess(vault)
    returncode, stdout, elapsed = run.finish()

    assert returncode == 1, run.stderr
    assert stdout == ""
    reason = run.stderr_lines[-1]
    expected = (
        f"no Redis master found among 2 candidate(s): "
        f"{mask_redis_url(first['url'])}=role=slave, {mask_redis_url(second['url'])}=role=slave; "
        f"gave up after {REDIS_MASTER_RESOLUTION_ATTEMPTS} attempt(s) in "
    )
    assert reason.startswith(expected), reason
    assert re.fullmatch(r"\d+\.\ds", reason[len(expected):]), reason
    # Bounded by the constants: exactly that many passes, a retry announced between each.
    assert [_role_calls(first), _role_calls(second)] == [REDIS_MASTER_RESOLUTION_ATTEMPTS] * 2
    assert run.stderr_lines.count(RETRY_EVENT) == REDIS_MASTER_RESOLUTION_ATTEMPTS - 1
    assert elapsed >= (REDIS_MASTER_RESOLUTION_ATTEMPTS - 1) * REDIS_MASTER_RETRY_DELAY_SECONDS
    assert elapsed < REDIS_MASTER_RESOLUTION_BUDGET_SECONDS, f"took {elapsed:.1f}s"
    # The reason survives where stderr does not: verbatim, in the journal, from this process,
    # at error priority so `journalctl -p err` finds it.
    assert _journal_records(run.proc.pid, SYSLOG_IDENT, since=run.started_at) == [
        (reason, str(syslog.LOG_ERR))
    ]
    assert BATCH_PASSWORD not in run.stderr


def test_no_pass_starts_once_the_budget_would_be_overrun(
    vault: _Vault, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The budget, not the attempt count, ends this run.

    It exists for a raised probe timeout, whose long passes would otherwise multiply. A
    budget one and a half delays long gives fast passes the same ordering: the second pass
    starts inside it, and a third would start past it.
    """
    first, second = vault.nodes["first"], vault.nodes["second"]
    assert REDIS_MASTER_RESOLUTION_ATTEMPTS > 2, "the attempt count would end this run first"
    asyncio.run(_command(first, "REPLICAOF", "127.0.0.1", "1"))
    _reset_stats(first, second)
    monkeypatch.setenv("HOME", str(vault.home))
    monkeypatch.setattr(
        bootstrap,
        "REDIS_MASTER_RESOLUTION_BUDGET_SECONDS",
        1.5 * REDIS_MASTER_RETRY_DELAY_SECONDS,
    )

    with pytest.raises(RuntimeVaultRunnerError, match=r"; gave up after 2 attempt\(s\) in "):
        asyncio.run(
            prepare_runtime_vault_command(
                redis_url=vault.urls,
                redis_key_prefix=KEY_PREFIX,
                manifest_path=str(vault.manifest),
                argv=["true"],
                master_key_file=str(vault.key_path),
                allow_dev_key=True,
                base_env=runner_env(provenance="batch_bootstrap", batch_principal=BATCH_USER),
            )
        )
    assert [_role_calls(first), _role_calls(second)] == [2, 2]


def test_two_masters_fail_at_once_without_a_retry(vault: _Vault, journal: None) -> None:
    first, second = vault.nodes["first"], vault.nodes["second"]
    asyncio.run(_command(second, "REPLICAOF", "NO", "ONE"))
    _reset_stats(first, second)

    run = _RunnerProcess(vault)
    returncode, stdout, _elapsed = run.finish()

    assert returncode == 1, run.stderr
    assert stdout == ""
    reason = run.stderr_lines[-1]
    assert reason == (
        "multiple Redis masters found (split-brain) among 2 candidate(s): "
        f"{mask_redis_url(first['url'])}=role=master, {mask_redis_url(second['url'])}=role=master"
    )
    # One pass, no retry: each node was asked its role exactly once.
    assert [_role_calls(first), _role_calls(second)] == [1, 1]
    assert RETRY_EVENT not in run.stderr_lines
    assert _journal_records(run.proc.pid, SYSLOG_IDENT, since=run.started_at) == [
        (reason, str(syslog.LOG_ERR))
    ]
    assert BATCH_PASSWORD not in run.stderr
