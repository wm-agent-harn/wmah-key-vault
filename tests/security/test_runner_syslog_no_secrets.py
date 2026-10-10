"""wmah-secret-run's pre-exec failure record carries no credential and no vault value (kv#81).

wmah-data's job runner withholds wmah-secret-run's stderr on purpose (ADR-0001 D4-e): it
cannot tell the runner's own words from the command's. The system-log record exists to get
the runner's own words out anyway, so it may carry only those. This is where that is proven,
against real Redis and the real journald, with a credential in every place a failing run's
configuration holds one: the Redis URL's password (in the environment, as deployed, or in a
--redis-url flag), an inherited credential-shaped variable, the master key, and a vault value
already decrypted in memory when the run fails.

Only pre-exec text can get there at all: the record is written in cli_run.main's except
clause, which runs only when the bootstrap raised before execve, and after execve no code of
this package runs in the process. The command's output is out of reach by construction; what
can still go wrong is the runner's own messages, and those are what these runs exercise.

Each test reads the record back from journald and holds the same rule over the run's whole
stderr, so a message that leaked on one channel and not the other would still go red.
"""

from __future__ import annotations

import asyncio
import base64
import secrets
from pathlib import Path

from tests.integration._runner_harness import (  # noqa: F401 - pytest fixtures
    BATCH_PASSWORD,
    BATCH_USER,
    SECRET_PATH,
    SECRET_VALUE,
    SYSLOG_IDENT,
    RunnerProcess,
    RunnerVault,
    audit_entries,
    command,
    journal,
    journal_records,
    pair,
    vault,
)
from wm_runtime_vault.redis_client import REDIS_URL_ENV

# Test-only values, generated for this module and used nowhere else.
INHERITED_CREDENTIAL_ENV = "KV81_FIXTURE_DB_PASSWORD"
INHERITED_CREDENTIAL = "inherited-fixture-password-7f3a"
WRONG_REDIS_PASSWORD = "wrong-fixture-password-91c2"
SPILLED_PASSWORD_TAIL = "kv81-spilled-password-tail"


def _failure_record(vault: RunnerVault, run: RunnerProcess) -> str:
    """Finish a run that must fail before exec; its one journal record, checked against stderr."""
    returncode, stdout, _ = run.finish()
    assert returncode == 1, run.stderr
    assert stdout == "", "the command ran: this is not a pre-exec failure"
    records = journal_records(run.proc.pid, SYSLOG_IDENT, since=run.started_at)
    assert [message for message, _ in records] == [run.stderr_lines[-1]], run.stderr
    return records[0][0]


def _assert_carries_none(vault: RunnerVault, run: RunnerProcess, record: str, **extra: str) -> None:
    forbidden = {
        "the Redis password": BATCH_PASSWORD,
        "the vault value": SECRET_VALUE,
        "the inherited credential": INHERITED_CREDENTIAL,
        "the master key, base64": base64.b64encode(vault.master_key).decode(),
        "the master key, hex": vault.master_key.hex(),
        **extra,
    }
    for channel, text in (("journal record", record), ("stderr", run.stderr)):
        leaked = sorted(name for name, value in forbidden.items() if value in text)
        assert not leaked, f"the {channel} carries {', '.join(leaked)}"


def _env(vault: RunnerVault, **extra: str) -> dict[str, str]:
    return vault.env({INHERITED_CREDENTIAL_ENV: INHERITED_CREDENTIAL, **extra})


def test_no_master_record_carries_no_secret(vault: RunnerVault, journal: None) -> None:
    asyncio.run(command(vault.nodes["first"], "REPLICAOF", "127.0.0.1", "1"))
    run = RunnerProcess(vault.argv(), _env(vault))
    record = _failure_record(vault, run)
    assert record.startswith("no Redis master found among 2 candidate(s): "), record
    _assert_carries_none(vault, run, record)


def test_split_brain_record_carries_no_secret(vault: RunnerVault, journal: None) -> None:
    asyncio.run(command(vault.nodes["second"], "REPLICAOF", "NO", "ONE"))
    run = RunnerProcess(vault.argv(), _env(vault))
    record = _failure_record(vault, run)
    assert record.startswith("multiple Redis masters found (split-brain)"), record
    _assert_carries_none(vault, run, record)


def test_a_rejected_redis_password_is_not_in_the_record(vault: RunnerVault, journal: None) -> None:
    wrong = [url.replace(BATCH_PASSWORD, WRONG_REDIS_PASSWORD) for url in vault.urls]
    run = RunnerProcess(vault.argv(), _env(vault, **{REDIS_URL_ENV: " ".join(wrong)}))
    record = _failure_record(vault, run)
    assert record.startswith("no Redis master found among 2 candidate(s): "), record
    _assert_carries_none(vault, run, record, **{"the rejected Redis password": WRONG_REDIS_PASSWORD})


def test_a_password_with_an_unencoded_slash_is_not_in_the_record(
    vault: RunnerVault, journal: None
) -> None:
    """The source fix in mask_redis_url. A '/' in the password ends the URL's authority there,
    so the rest of the password, the '@' and the host parse as the path, and the front parses
    as host:port. The mask used to return such a URL verbatim — password included — into
    the no-master message, and so into stderr and this record."""
    spilled = f"redis://{BATCH_USER}:9/{SPILLED_PASSWORD_TAIL}@127.0.0.1:{vault.nodes['first']['port']}/0"
    run = RunnerProcess(
        vault.argv(redis_urls=[spilled, vault.nodes["second"]["url"]]), _env(vault)
    )
    record = _failure_record(vault, run)
    assert record.startswith("no Redis master found among 2 candidate(s): <redis-candidate>="), record
    _assert_carries_none(
        vault,
        run,
        record,
        **{
            "the tail of the password": SPILLED_PASSWORD_TAIL,
            "the front of the password, as host:port": f"{BATCH_USER}:9",
        },
    )


def test_a_failure_after_a_value_was_decrypted_does_not_carry_it(
    vault: RunnerVault, tmp_path: Path, journal: None
) -> None:
    manifest = tmp_path / "two.manifest.yaml"
    manifest.write_text(
        f"RETRY_TOKEN:\n  path: {SECRET_PATH}\n"
        "MISSING_TOKEN:\n  path: dev/wmah-retry/MISSING_TOKEN\n",
        encoding="utf-8",
    )
    first = vault.nodes["first"]
    before = len(audit_entries(first))
    run = RunnerProcess(vault.argv(manifest=manifest), _env(vault))
    record = _failure_record(vault, run)
    assert record == "runtime vault secret not found: dev/wmah-retry/MISSING_TOKEN"
    # Not vacuous: the value really was read and decrypted before the run failed.
    reads = [
        entry
        for entry in audit_entries(first)[before:]
        if entry["event_type"] == "read_access" and entry.get("secret_path") == SECRET_PATH
    ]
    assert [entry.get("provenance") for entry in reads] == ["batch_bootstrap"]
    _assert_carries_none(vault, run, record)


def test_a_decrypt_failure_carries_neither_the_value_nor_either_key(
    vault: RunnerVault, journal: None
) -> None:
    other_key = secrets.token_bytes(32)
    vault.key_path.write_bytes(other_key)
    run = RunnerProcess(vault.argv(), _env(vault))
    record = _failure_record(vault, run)
    assert record == "runtime vault decryption failed"
    _assert_carries_none(
        vault,
        run,
        record,
        **{
            "the run's master key, base64": base64.b64encode(other_key).decode(),
            "the run's master key, hex": other_key.hex(),
        },
    )
