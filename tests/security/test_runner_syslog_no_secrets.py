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

Every family of failure that reaches the record is run here: Redis unreachable (one candidate
and two), Redis auth rejected, no master, split-brain, a missing secret after another was
decrypted, a decrypt failure, and bad configuration or argv (runner identity missing or
wrong, a master key file that does not parse, a manifest that does not parse, no command,
a --redis-url flag of the wrong shape).
argparse's own refusals — no Redis URL at all, a malformed WM_RUNTIME_VAULT_REDIS_URL —
exit 2 through parser.error and never reach the record; they stay stderr-only, as before.
"""

from __future__ import annotations

import asyncio
import base64
import secrets
import socket
from pathlib import Path

import pytest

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
from wm_runtime_vault.bootstrap import BATCH_BOOTSTRAP_PRINCIPAL_ENV, RUNNER_PROVENANCE_ENV
from wm_runtime_vault.redis_client import (
    REDIS_URL_ENV,
    _malformed_redis_candidate,
    default_redis_client_factory,
    mask_redis_url,
)

# Test-only values, generated for this module and used nowhere else.
INHERITED_CREDENTIAL_ENV = "KV81_FIXTURE_DB_PASSWORD"
INHERITED_CREDENTIAL = "inherited-fixture-password-7f3a"
WRONG_REDIS_PASSWORD = "wrong-fixture-password-91c2"
SPILLED_PASSWORD_TAIL = "kv81-spilled-password-tail"
# Key material that does not parse as a key: 31 bytes, not base64 for 32.
UNPARSEABLE_KEY_MATERIAL = "dev-key-fixture-material-31byte"
# Two halves of a password: a front that alone reads as a port, or as a host:port's port
# that will not parse, and the tail after the unencoded space or slash.
NUMERIC_PASSWORD_FRONT = "48213"
ALPHA_PASSWORD_FRONT = "MKa7Q"
PASSWORD_TAIL = "kv81-password-tail-after-the-split"
# The shape check's refusal of the first --redis-url (kv#79): the position, never the value.
MALFORMED_FIRST_CANDIDATE = "Redis URL candidate #1 is not a well-formed redis:// URL ("


def _failure_record(vault: RunnerVault, run: RunnerProcess) -> str:
    """Finish a run that must fail before exec; its one journal record, checked against stderr."""
    returncode, stdout, _ = run.finish()
    assert returncode == 1, run.stderr
    assert stdout == "", "the command ran: this is not a pre-exec failure"
    records = journal_records(run.proc.pid, SYSLOG_IDENT, since=run.started_at)
    assert len(records) == 1, records
    record = records[0][0]
    # The reason is the tail of stderr; it can span lines (a YAML error quotes the manifest).
    assert "\n".join(run.stderr_lines[-len(record.split("\n")):]) == record, run.stderr
    return record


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
    """A '/' in the password ends the URL's authority there, so the rest of the password, the
    '@' and the host parse as the path. That path fails the shape check, which since kv#79
    holds for a --redis-url flag too: the run stops before any client is built, naming the
    candidate by position, and no candidate reaches master selection or its message. The
    same spill through a '?' still does — the next test."""
    spilled = f"redis://{BATCH_USER}:9/{SPILLED_PASSWORD_TAIL}@127.0.0.1:{vault.nodes['first']['port']}/0"
    run = RunnerProcess(
        vault.argv(redis_urls=[spilled, vault.nodes["second"]["url"]]), _env(vault)
    )
    record = _failure_record(vault, run)
    assert record.startswith(MALFORMED_FIRST_CANDIDATE), record
    _assert_carries_none(
        vault,
        run,
        record,
        **{
            "the tail of the password": SPILLED_PASSWORD_TAIL,
            "the front of the password, as host:port": f"{BATCH_USER}:9",
        },
    )


def test_a_password_with_an_unencoded_question_mark_is_not_in_the_record(
    vault: RunnerVault, journal: None
) -> None:
    """The source fix in mask_redis_url. A '?' in the password ends the URL's authority like a
    '/', but the rest of the password, the '@' and the host land in the query, which the shape
    check does not read, and the front parses as host:port. So this candidate reaches master
    selection, and the mask used to return it verbatim — password included — into the
    no-master message, and so into stderr and this record."""
    spilled = f"redis://{BATCH_USER}:9?{SPILLED_PASSWORD_TAIL}@127.0.0.1:{vault.nodes['first']['port']}/0"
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


def _closed_port() -> int:
    """A loopback port nothing listens on: connecting to it is refused."""
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


def _unreachable_url() -> str:
    return f"redis://{BATCH_USER}:{BATCH_PASSWORD}@127.0.0.1:{_closed_port()}/0"


def test_an_unreachable_pair_is_not_in_the_record(vault: RunnerVault, journal: None) -> None:
    urls = f"{_unreachable_url()} {_unreachable_url()}"
    run = RunnerProcess(vault.argv(), _env(vault, **{REDIS_URL_ENV: urls}))
    record = _failure_record(vault, run)
    assert record.startswith("no Redis master found among 2 candidate(s): "), record
    assert record.count("=ConnectionError") == 2, record
    _assert_carries_none(vault, run, record)


def test_a_single_unreachable_candidate_is_not_in_the_record(
    vault: RunnerVault, journal: None
) -> None:
    """One candidate whose role probe fails is let through (compatibility), so this run dies
    a step later, at the ACL WHOAMI that verifies the runner's identity."""
    run = RunnerProcess(vault.argv(), _env(vault, **{REDIS_URL_ENV: _unreachable_url()}))
    record = _failure_record(vault, run)
    assert record == "runtime vault runner principal verification failed"
    _assert_carries_none(vault, run, record)


def _bad_config(case: str, vault: RunnerVault, tmp_path: Path) -> tuple[list, dict[str, str], str, dict[str, str]]:
    """(argv, env, the reason it must exit with, extra strings it must not carry)."""
    argv, env = vault.argv(), _env(vault)
    if case == "runner identity missing":
        del env[RUNNER_PROVENANCE_ENV]
        return argv, env, f"{RUNNER_PROVENANCE_ENV} is required", {}
    if case == "runner identity wrong":
        env[BATCH_BOOTSTRAP_PRINCIPAL_ENV] = "rv_someone_else"
        reason = (
            "runtime vault runner principal mismatch for batch_bootstrap: "
            f"expected rv_someone_else, got {BATCH_USER}"
        )
        return argv, env, reason, {}
    if case == "master key file does not parse":
        vault.key_path.write_text(UNPARSEABLE_KEY_MATERIAL, encoding="utf-8")
        reason = "runtime vault master key must decode to exactly 32 bytes"
        return argv, env, reason, {"the unparseable key material": UNPARSEABLE_KEY_MATERIAL}
    if case == "manifest does not parse":
        manifest = tmp_path / "broken.manifest.yaml"
        manifest.write_text("RETRY_TOKEN: [path, unclosed\n", encoding="utf-8")
        reason = f"failed to parse runtime vault manifest {manifest}: "
        return vault.argv(manifest=manifest), env, reason, {}
    if case == "no command":
        argv = argv[: argv.index("--") + 1]
        return argv, env, "target command is required after '--'", {}
    raise AssertionError(case)


@pytest.mark.parametrize(
    "case",
    [
        "runner identity missing",
        "runner identity wrong",
        "master key file does not parse",
        "manifest does not parse",
        "no command",
    ],
)
def test_a_bad_config_or_argv_is_not_in_the_record(
    case: str, vault: RunnerVault, tmp_path: Path, journal: None
) -> None:
    argv, env, reason, extra = _bad_config(case, vault, tmp_path)
    run = RunnerProcess(argv, env)
    record = _failure_record(vault, run)
    if reason.endswith(": "):
        assert record.startswith(reason), record
    else:
        assert record == reason
    _assert_carries_none(vault, run, record, **extra)


def test_a_password_split_at_a_space_is_refused_before_it_can_reach_the_record(
    vault: RunnerVault, journal: None
) -> None:
    """kv#81 1R condition 1. The env value is split on whitespace, so a password with an
    unencoded space became two candidates: `redis://rv_batch:48213` — a valid URL, host
    rv_batch, port 48213 — and a scheme-less tail. The front passed the validator and the
    mask verbatim and was reported after three passes. The tail is now refused up front
    (rc 2 through parser.error, which never reaches the record), by position only."""
    port = vault.nodes["first"]["port"]
    split = f"redis://{BATCH_USER}:{NUMERIC_PASSWORD_FRONT} {PASSWORD_TAIL}@127.0.0.1:{port}/0"
    run = RunnerProcess(vault.argv(), _env(vault, **{REDIS_URL_ENV: split}))
    returncode, stdout, _ = run.finish()
    assert returncode == 2, run.stderr
    assert stdout == ""
    assert f"{REDIS_URL_ENV} candidate #2 is not a well-formed redis:// URL" in run.stderr
    assert journal_records(run.proc.pid, SYSLOG_IDENT, since=run.started_at) == []
    for fragment in (NUMERIC_PASSWORD_FRONT, PASSWORD_TAIL, f"{BATCH_USER}:"):
        assert fragment not in run.stderr, f"stderr carries {fragment!r}"


def test_a_single_replica_candidate_is_masked_in_the_record(
    vault: RunnerVault, journal: None
) -> None:
    """kv#81 1R info 5a: the one record site that quotes a candidate outside master
    selection. Correct today; this pins it."""
    replica = vault.nodes["second"]["url"]
    run = RunnerProcess(vault.argv(), _env(vault, **{REDIS_URL_ENV: replica}))
    record = _failure_record(vault, run)
    assert record == "single Redis candidate is a replica, not a master: " + mask_redis_url(replica)
    _assert_carries_none(vault, run, record)


def test_a_client_that_cannot_be_built_is_reported_without_its_exception(
    vault: RunnerVault, journal: None
) -> None:
    """kv#81 1R info 5b: when redis-py cannot build the client, the record is the fixed text,
    never the exception's. This candidate passes the shape check (kv#79 does not read the
    query) and fails in from_url on its db value. The input 5b was written for, a port that
    does not parse, failed there too — with a ValueError quoting the front of the password —
    but is now refused by the shape check first: the next test."""
    port = vault.nodes["first"]["port"]
    url = f"redis://{BATCH_USER}:{BATCH_PASSWORD}@127.0.0.1:{port}/0?db={PASSWORD_TAIL}"
    # Not vacuous: the shape check lets it through, and building the client really raises.
    assert not _malformed_redis_candidate(url)
    with pytest.raises(ValueError) as built:
        default_redis_client_factory(url)
    run = RunnerProcess(vault.argv(redis_urls=[url]), _env(vault))
    record = _failure_record(vault, run)
    assert record == "failed to initialize runtime vault redis client"
    assert str(built.value) not in record
    _assert_carries_none(vault, run, record, **{"the tail of the password": PASSWORD_TAIL})


def test_a_candidate_whose_port_does_not_parse_is_refused_by_position(
    vault: RunnerVault, journal: None
) -> None:
    """The input kv#81 1R info 5b was written for. redis-py's from_url would fail on its port
    with a ValueError quoting the front of the password; since kv#79 the shape check refuses
    it before from_url is reached, and the record names the candidate by position only."""
    port = vault.nodes["first"]["port"]
    url = f"redis://{BATCH_USER}:{ALPHA_PASSWORD_FRONT}/{PASSWORD_TAIL}@127.0.0.1:{port}/0"
    run = RunnerProcess(vault.argv(redis_urls=[url]), _env(vault))
    record = _failure_record(vault, run)
    assert record.startswith(MALFORMED_FIRST_CANDIDATE), record
    _assert_carries_none(
        vault,
        run,
        record,
        **{"the front of the password": ALPHA_PASSWORD_FRONT, "the tail of the password": PASSWORD_TAIL},
    )
