"""wmah-secret-run's master selection under a transient fault, on two real Redis nodes (kv#81).

One probe pass that found no master used to end the run. On the 1-minute sinks the next
tick recovered; for a once-a-day job the next attempt is 24 hours away. A pass that finds no
master is now retried a bounded number of times, and two masters still fail at once.

Where a test watches a run recover or fail, the runner is the installed console script (see
tests/integration/_runner_harness.py). A fault is held for the first pass and lifted only
when the runner announces its retry on stderr, so whether a test sees the fault does not
depend on how fast this host starts Python. The normal-path and budget tests call the
bootstrap in-process, where its duration and a constant can be measured and set directly.

A run that fails before exec also sends its reason to the system log, because under Prefect
stderr is captured and only its size is kept. The last tests here hold that record to the
rule that it must never change the run's outcome.
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
import secrets
import shutil
import subprocess
import sys
import syslog
import time
from pathlib import Path

import pytest

from tests.integration._docker_lane import REQUIRE_JOURNAL_ENV, lane_unavailable
from tests.integration._fake_redis import runner_env
from tests.integration._runner_harness import (  # noqa: F401 - pytest fixtures
    BATCH_PASSWORD,
    BATCH_USER,
    KEY_PREFIX,
    RETRY_EVENT,
    SECRET_PATH,
    SECRET_VALUE,
    SYSLOG_IDENT,
    RunnerProcess,
    RunnerVault,
    audit_entries,
    command,
    docker,
    journal,
    journal_records,
    pair,
    reset_stats,
    role_calls,
    vault,
)
from wm_runtime_vault import bootstrap, cli_run
from wm_runtime_vault.bootstrap import (
    REDIS_MASTER_RESOLUTION_ATTEMPTS,
    REDIS_MASTER_RESOLUTION_BUDGET_SECONDS,
    REDIS_MASTER_RETRY_DELAY_SECONDS,
    RuntimeVaultPreparedCommand,
    RuntimeVaultRunnerError,
    prepare_runtime_vault_command,
)
from wm_runtime_vault.redis_client import mask_redis_url

# Hides journald's sockets from one command: a private mount namespace (an unprivileged user
# namespace makes that possible without root) with an empty tmpfs over their directory, so
# /dev/log -> /run/systemd/journal/dev-log resolves to nothing.
WITHOUT_SYSLOG = [
    "unshare", "--user", "--map-root-user", "--mount", "--",
    "sh", "-c", 'mount -t tmpfs tmpfs /run/systemd/journal && exec "$@"', "sh",
]
DEV_LOG_PROBE = (
    "import socket\n"
    "s = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)\n"
    "try:\n"
    "    s.connect('/dev/log')\n"
    "    print('connected')\n"
    "except OSError as exc:\n"
    "    print(type(exc).__name__)\n"
)


def _hold_fault_for_first_pass(run: RunnerProcess, lift) -> float | None:
    """Lift the fault once the first pass has failed; the time lifting took, or None."""
    if not run.wait_for_first_retry():
        return None
    started = time.monotonic()
    lift()
    return time.monotonic() - started


def _assert_recovered(run: RunnerProcess, lifted_in: float | None) -> None:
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


def _prepare_in_process(vault: RunnerVault) -> RuntimeVaultPreparedCommand:
    return asyncio.run(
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


def test_a_healthy_pair_is_selected_in_one_pass_with_no_wait(
    vault: RunnerVault, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    first, second = vault.nodes["first"], vault.nodes["second"]
    monkeypatch.setenv("HOME", str(vault.home))
    caplog.set_level(logging.WARNING, logger="wm_runtime_vault.audit")
    reset_stats(first, second)

    started = time.monotonic()
    prepared = _prepare_in_process(vault)
    elapsed = time.monotonic() - started

    assert prepared.env["RETRY_TOKEN"] == SECRET_VALUE
    assert [role_calls(first), role_calls(second)] == [1, 1]
    assert RETRY_EVENT not in [record.msg for record in caplog.records]
    # The whole bootstrap, local Redis included, against the delay a retry would add.
    assert elapsed < REDIS_MASTER_RETRY_DELAY_SECONDS, f"took {elapsed:.2f}s"


def test_a_master_that_stops_answering_for_one_pass_is_found_by_the_retry(
    vault: RunnerVault,
) -> None:
    first = vault.nodes["first"]
    # Frozen, the master still accepts the TCP connection and answers nothing: the probe runs
    # into its timeout, which is the measured shape of the sink failures.
    docker("pause", first["id"], check=True)
    try:
        run = RunnerProcess(vault.argv(), vault.env())
        lifted_in = _hold_fault_for_first_pass(
            run, lambda: docker("unpause", first["id"], check=True)
        )
    finally:
        docker("unpause", first["id"])
    _assert_recovered(run, lifted_in)
    assert BATCH_PASSWORD not in run.stderr


def test_a_failover_caught_between_demotion_and_promotion_is_found_by_the_retry(
    vault: RunnerVault,
) -> None:
    first, second = vault.nodes["first"], vault.nodes["second"]
    # The old master is demoted first — replicating from a port nothing listens on, it answers
    # ROLE as a replica — and the new one is promoted only after the runner's first pass.
    asyncio.run(command(first, "REPLICAOF", "127.0.0.1", "1"))
    before = len(audit_entries(second))
    run = RunnerProcess(vault.argv(), vault.env())
    lifted_in = _hold_fault_for_first_pass(
        run, lambda: asyncio.run(command(second, "REPLICAOF", "NO", "ONE"))
    )
    _assert_recovered(run, lifted_in)
    # Served by the promoted node: the runner's read is recorded on its audit stream.
    reads = [
        entry
        for entry in audit_entries(second)[before:]
        if entry["event_type"] == "read_access" and entry.get("secret_path") == SECRET_PATH
    ]
    assert [entry.get("provenance") for entry in reads] == ["batch_bootstrap"]


def test_a_run_that_never_finds_a_master_stops_at_the_bound_and_says_why(
    vault: RunnerVault, journal: None
) -> None:
    first, second = vault.nodes["first"], vault.nodes["second"]
    asyncio.run(command(first, "REPLICAOF", "127.0.0.1", "1"))
    reset_stats(first, second)

    run = RunnerProcess(vault.argv(), vault.env())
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
    assert [role_calls(first), role_calls(second)] == [REDIS_MASTER_RESOLUTION_ATTEMPTS] * 2
    assert run.stderr_lines.count(RETRY_EVENT) == REDIS_MASTER_RESOLUTION_ATTEMPTS - 1
    assert elapsed >= (REDIS_MASTER_RESOLUTION_ATTEMPTS - 1) * REDIS_MASTER_RETRY_DELAY_SECONDS
    assert elapsed < REDIS_MASTER_RESOLUTION_BUDGET_SECONDS, f"took {elapsed:.1f}s"
    # The reason survives where stderr does not: verbatim, in the journal, from this process,
    # at error priority so `journalctl -p err` finds it.
    assert journal_records(run.proc.pid, SYSLOG_IDENT, since=run.started_at) == [
        (reason, str(syslog.LOG_ERR))
    ]
    assert BATCH_PASSWORD not in run.stderr


def test_no_pass_starts_once_the_budget_would_be_overrun(
    vault: RunnerVault, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The budget, not the attempt count, ends this run.

    It exists for a raised probe timeout, whose long passes would otherwise multiply. A
    budget one and a half delays long gives fast passes the same ordering: the second pass
    starts inside it, and a third would start past it.
    """
    first, second = vault.nodes["first"], vault.nodes["second"]
    assert REDIS_MASTER_RESOLUTION_ATTEMPTS > 2, "the attempt count would end this run first"
    asyncio.run(command(first, "REPLICAOF", "127.0.0.1", "1"))
    reset_stats(first, second)
    monkeypatch.setenv("HOME", str(vault.home))
    monkeypatch.setattr(
        bootstrap,
        "REDIS_MASTER_RESOLUTION_BUDGET_SECONDS",
        1.5 * REDIS_MASTER_RETRY_DELAY_SECONDS,
    )

    with pytest.raises(RuntimeVaultRunnerError, match=r"; gave up after 2 attempt\(s\) in "):
        _prepare_in_process(vault)
    assert [role_calls(first), role_calls(second)] == [2, 2]


def test_two_masters_fail_at_once_without_a_retry(vault: RunnerVault, journal: None) -> None:
    first, second = vault.nodes["first"], vault.nodes["second"]
    asyncio.run(command(second, "REPLICAOF", "NO", "ONE"))
    reset_stats(first, second)

    run = RunnerProcess(vault.argv(), vault.env())
    returncode, stdout, _elapsed = run.finish()

    assert returncode == 1, run.stderr
    assert stdout == ""
    reason = run.stderr_lines[-1]
    assert reason == (
        "multiple Redis masters found (split-brain) among 2 candidate(s): "
        f"{mask_redis_url(first['url'])}=role=master, {mask_redis_url(second['url'])}=role=master"
    )
    # One pass, no retry: each node was asked its role exactly once.
    assert [role_calls(first), role_calls(second)] == [1, 1]
    # stderr is the probe's warning and the reason, and nothing else: the system-log record
    # adds no line of its own here (libc would, with LOG_PERROR).
    assert run.stderr_lines == ["runtime_vault_redis_split_brain", reason]
    assert journal_records(run.proc.pid, SYSLOG_IDENT, since=run.started_at) == [
        (reason, str(syslog.LOG_ERR))
    ]
    assert BATCH_PASSWORD not in run.stderr


# --- the failure record never changes the outcome ------------------------------------------


def test_an_unavailable_syslog_socket_changes_neither_the_exit_nor_stderr(
    vault: RunnerVault, journal: None
) -> None:
    """The same failure with and without journald's sockets: rc and stderr byte-identical.

    Split-brain, because its message carries no elapsed time and so must match exactly. The
    socket is proven gone in the same kind of namespace, and the journal is proven to have
    received nothing from the hidden run; without both, "identical" would say nothing.
    """
    if shutil.which("unshare") is None:
        lane_unavailable("unshare is required to hide /dev/log", require_env=REQUIRE_JOURNAL_ENV)
    probe = subprocess.run(
        [*WITHOUT_SYSLOG, sys.executable, "-c", DEV_LOG_PROBE],
        capture_output=True, text=True, check=False,
    )
    if probe.returncode != 0:
        lane_unavailable(
            f"cannot hide /dev/log here (no unprivileged mount namespace): {probe.stderr.strip()}",
            require_env=REQUIRE_JOURNAL_ENV,
        )
    assert probe.stdout.strip() == "FileNotFoundError", probe.stdout

    asyncio.run(command(vault.nodes["second"], "REPLICAOF", "NO", "ONE"))
    with_log = RunnerProcess(vault.argv(), vault.env())
    with_log_rc, with_log_out, _ = with_log.finish()
    without_log = RunnerProcess([*WITHOUT_SYSLOG, *vault.argv()], vault.env())
    without_log_rc, without_log_out, _ = without_log.finish()

    assert (without_log_rc, without_log_out, without_log.stderr) == (
        with_log_rc, with_log_out, with_log.stderr
    )
    assert with_log_rc == 1
    assert with_log.stderr_lines[-1].startswith("multiple Redis masters found (split-brain)")
    assert len(journal_records(with_log.proc.pid, SYSLOG_IDENT, since=with_log.started_at)) == 1
    assert journal_records(without_log.proc.pid, SYSLOG_IDENT, since=without_log.started_at) == []


def test_a_reason_that_carries_a_surrogate_still_exits_with_it_and_reaches_the_journal(
    vault: RunnerVault, tmp_path: Path, journal: None
) -> None:
    """argv decodes with surrogateescape, so a --manifest path can put a lone surrogate in the
    reason. syslog.syslog raises on one; unescaped, that traceback replaced the exit."""
    missing = os.fsencode(tmp_path) + b"/manifest-\xff.yaml"
    run = RunnerProcess(vault.argv(manifest=missing), vault.env())
    returncode, stdout, _ = run.finish()

    assert returncode == 1, run.stderr
    assert stdout == ""
    assert "Traceback" not in run.stderr
    reason = run.stderr_lines[-1]
    assert reason == f"failed to read runtime vault manifest {os.fsdecode(tmp_path)}/manifest-\\udcff.yaml"
    assert journal_records(run.proc.pid, SYSLOG_IDENT, since=run.started_at) == [
        (reason, str(syslog.LOG_ERR))
    ]


def test_the_failure_record_escapes_the_two_texts_syslog_refuses(journal: None) -> None:
    """NUL is the other one. No pre-exec message is known to carry it; the call is proven
    unable to raise on it anyway, against the real journald."""
    ident = f"wmah-kv-record-test-{secrets.token_hex(4)}"
    sent_at = time.time()
    cli_run._report_to_system_log(ident, "nul\x00 and surrogate \udcff")
    assert journal_records(os.getpid(), ident, since=sent_at) == [
        ("nul\\x00 and surrogate \\udcff", str(syslog.LOG_ERR))
    ]
