"""Audit search and overview against a real PostgreSQL (kv#69).

The schema is not restated here: a disposable postgres:17 is migrated by flyway/flyway:11
with the sibling wmah-data checkout's own `migration/` directory, so these queries run
against whatever wmah-data actually ships. The directory comes from WMAH_DATA_MIGRATION_DIR
(empty = unset) and defaults to `../wmah-data/migration` relative to THIS checkout, not to
the working directory. WMAH_REQUIRE_PG=1 turns a missing docker or migration directory into
a failure; so does a schema without the `reason` column (wmah-data V042), which the app
selects.

As in production, the app connects as a role that OWNS vault_audit — so the INSERT refusal
proven below comes from the read-only transaction alone, not from a missing privilege.
"""

from __future__ import annotations

import asyncio
import logging
import math
import os
import subprocess
import time
from collections.abc import Iterator
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest

pytest.importorskip("fastapi")
psycopg = pytest.importorskip("psycopg")

from tests.integration._admin_harness import (  # noqa: E402,F401
    OPERATOR,
    AdminClient,
    FakeBackend,
    RealBackend,
    admin_config,
    backend,
    container_ip,
    docker,
    real_redis_urls,
    running_app,
    serve,
)
from tests.integration._docker_lane import (  # noqa: E402
    REQUIRE_PG_ENV,
    lane_unavailable,
    require_docker,
)
from wm_runtime_vault.admin.app import create_app  # noqa: E402
from wm_runtime_vault.admin.audit_pg import (  # noqa: E402
    _EVENT_LISTS_SQL,
    _OVERVIEW_COUNTS_SQL,
    AuditBucketsQuery,
    AuditFilters,
    AuditReader,
)
from wm_runtime_vault.admin.config import (  # noqa: E402
    ADMIN_LOOKUP_OPERATIONS,
    ADMIN_PROVENANCE,
    ADMIN_SERVICE_SEGMENT,
    API_PREFIX,
    AUDIT_BUCKET_MIN_SECONDS,
    AUDIT_BUCKETS_MAX,
    AUDIT_PAGE_MAX_LIMIT,
    AUDIT_STATEMENT_TIMEOUT_ENV,
    DATABASE_URL_ENV,
    DEFAULT_AUDIT_STATEMENT_TIMEOUT_MS,
    OVERVIEW_WINDOW_HOURS,
    OWN_SECRET_RECENT_LIMIT,
    PG_STATEMENT_TIMEOUT_MAX_MS,
    RECENT_EVENTS_LIMIT,
)
from wm_runtime_vault.bootstrap import RUNNER_PROVENANCE_TO_PRINCIPAL_ENV  # noqa: E402

POSTGRES_IMAGE = os.environ.get("WM_RUNTIME_VAULT_TEST_POSTGRES_IMAGE", "postgres:17")
FLYWAY_IMAGE = os.environ.get("WM_RUNTIME_VAULT_TEST_FLYWAY_IMAGE", "flyway/flyway:11")
MIGRATION_DIR_ENV = "WMAH_DATA_MIGRATION_DIR"
DEFAULT_MIGRATION_DIR = Path(__file__).resolve().parents[2].parent / "wmah-data" / "migration"
DATABASE = "wm_db"
SUPERUSER_PASSWORD = "pg_root_local_pw"  # throwaway container only
APP_ROLE = "wm_user"
APP_PASSWORD = "wm_user_local_pw"  # throwaway container only
READY_TIMEOUT_SECONDS = 120.0
FLYWAY_TIMEOUT_SECONDS = 600

NOW = datetime.now(timezone.utc)
TIE = NOW - timedelta(hours=2)
DEMO = "dev/wmah-demo/API_TOKEN"
OWN = "dev/wmah-vault-admin/WMAH_VAULT_ADMIN_OPERATORS"
DATA = "prod/wmah-data/DATABASE_URL"
COLUMNS = (
    "stream_entry_id", "event_type", "occurred_at", "secret_path", "version", "provenance",
    "operation", "prefix", "actor", "outcome", "is_lifecycle", "can_decrypt", "reason",
)
# Newest first is the order the API returns. 1-0 and 2-0 share an occurred_at, so the
# stream id alone orders them — and a page boundary will be made to fall between them.
ROWS = [
    ("8-0", "secret_write", NOW - timedelta(minutes=40), OWN, "rv2", "admin_ui", None, None, "bob", "ok", True, True, None),
    ("7-0", "permission_denied", NOW - timedelta(minutes=50), "prod/wm-lag/X", "", "gateway_bootstrap", "read", "", None, "denied", False, None, None),
    ("6-0", "read_access", NOW - timedelta(minutes=60), DATA, "rv1", "batch_bootstrap", "read", None, None, "ok", False, True, None),
    # Keyless, by this app: excluded from the keyless figure, counted on its own line.
    ("5-0", "read_access", NOW - timedelta(minutes=70), None, None, "admin_ui", "list", None, "alice", "ok", False, False, None),
    # Keyless, by the CLI — whose events carry NO provenance. The keyless figure exists for this row.
    ("4-0", "read_access", NOW - timedelta(minutes=80), None, None, None, "list", "prod/wmah-data", None, "ok", False, False, None),
    ("3-0", "read_access", NOW - timedelta(minutes=90), DEMO, "v1", "admin_ui", "reveal", None, "alice", "authorized", False, True, "INC-1 checked the rotated token"),
    ("2-0", "secret_activate", TIE, DEMO, "v1", "admin_ui", None, None, "alice", "ok", True, True, None),
    ("1-0", "secret_write", TIE, DEMO, "v1", "admin_ui", None, None, "alice", "ok", True, True, None),
    ("9-0", "read_access", NOW - timedelta(hours=30), DATA, "rv1", "batch_bootstrap", "read", None, None, "ok", False, False, None),
]
NEWEST_FIRST = [row[0] for row in ROWS]


def _migration_dir() -> Path:
    raw = os.environ.get(MIGRATION_DIR_ENV, "").strip()
    return Path(raw) if raw else DEFAULT_MIGRATION_DIR


def _psql(container_id: str, sql: str, *, user: str = "postgres") -> str:
    result = docker(
        "exec", container_id, "psql", "-U", user, "-d", DATABASE, "-v", "ON_ERROR_STOP=1",
        "-tAc", sql,
    )
    assert result.returncode == 0, result.stderr
    return result.stdout.strip()


@pytest.fixture(scope="module")
def audit_db() -> Iterator[dict[str, Any]]:
    require_docker(require_env=REQUIRE_PG_ENV, purpose="admin audit tests against real PostgreSQL")
    migrations = _migration_dir()
    if not migrations.is_dir() or not any(migrations.glob("V*__*.sql")):
        lane_unavailable(
            f"no wmah-data migrations at {migrations} (set {MIGRATION_DIR_ENV})",
            require_env=REQUIRE_PG_ENV,
        )
    started = docker(
        "run", "--rm", "-d", "-e", f"POSTGRES_PASSWORD={SUPERUSER_PASSWORD}",
        "-e", f"POSTGRES_DB={DATABASE}", "-p", "127.0.0.1::5432", POSTGRES_IMAGE,
    )
    if started.returncode != 0:
        lane_unavailable(
            f"failed to start a PostgreSQL container: {started.stderr.strip()}",
            require_env=REQUIRE_PG_ENV,
        )
    container_id = started.stdout.strip()
    try:
        deadline = time.monotonic() + READY_TIMEOUT_SECONDS
        while docker("exec", container_id, "psql", "-U", "postgres", "-d", DATABASE, "-tAc", "select 1").returncode != 0:
            assert time.monotonic() < deadline, "PostgreSQL never became ready"
            time.sleep(1)
        flyway = subprocess.run(
            [
                "docker", "run", "--rm", "-v", f"{migrations}:/flyway/sql:ro", FLYWAY_IMAGE,
                "-locations=filesystem:/flyway/sql",
                f"-url=jdbc:postgresql://{container_ip(container_id)}:5432/{DATABASE}",
                "-user=postgres", f"-password={SUPERUSER_PASSWORD}", "migrate",
            ],
            capture_output=True, text=True, check=False, timeout=FLYWAY_TIMEOUT_SECONDS,
        )
        assert flyway.returncode == 0, flyway.stdout[-4000:] + flyway.stderr[-4000:]
        has_reason = _psql(
            container_id,
            "select count(*) from information_schema.columns where table_schema = 'vault_audit' "
            "and table_name = 'audit_events' and column_name = 'reason'",
        )
        if has_reason != "1":
            lane_unavailable(
                f"the migrations at {migrations} predate the reason column (wmah-data V042)",
                require_env=REQUIRE_PG_ENV,
            )
        _psql(
            container_id,
            f"create role {APP_ROLE} login password '{APP_PASSWORD}'; "
            f"alter schema vault_audit owner to {APP_ROLE}; "
            f"alter table vault_audit.audit_events owner to {APP_ROLE}; "
            f"alter table vault_audit.sink_checkpoint owner to {APP_ROLE};",
        )
        port = docker("port", container_id, "5432/tcp", check=True).stdout.strip().rsplit(":", 1)[1]
        dsn = f"postgresql://{APP_ROLE}:{APP_PASSWORD}@127.0.0.1:{port}/{DATABASE}"
        # Seeded over an ordinary read-write connection by the owning role — which is also
        # the control for the INSERT refusal: this account CAN write, outside read-only.
        with psycopg.connect(dsn, autocommit=True) as connection:
            placeholders = ", ".join(["%s"] * len(COLUMNS))
            for row in ROWS:
                connection.execute(
                    f"insert into vault_audit.audit_events ({', '.join(COLUMNS)}) values ({placeholders})",
                    row,
                )
        yield {
            "dsn": dsn,
            # The harness's own account, to hold a lock the app's role must wait on.
            "superuser_dsn": f"postgresql://postgres:{SUPERUSER_PASSWORD}@127.0.0.1:{port}/{DATABASE}",
            "container_id": container_id,
            "migrations": migrations,
        }
    finally:
        docker("rm", "-f", "-v", container_id)


def _app_client(audit_db: dict[str, Any], real_redis_urls: dict[str, str], monkeypatch: pytest.MonkeyPatch):
    config = admin_config(
        monkeypatch, redis_url=real_redis_urls["admin"], **{DATABASE_URL_ENV: audit_db["dsn"]}
    )
    return serve(create_app(config))


def test_the_apps_own_connection_cannot_write(audit_db: dict[str, Any]) -> None:
    reader = AuditReader(audit_db["dsn"])

    async def read_only_setting() -> str:
        async with reader.read_only_connection() as connection:
            row = await (await connection.execute("show transaction_read_only")).fetchone()
            return row["transaction_read_only"]

    async def attempt_insert() -> None:
        async with reader.read_only_connection() as connection:
            await connection.execute(
                "insert into vault_audit.audit_events (stream_entry_id, event_type, occurred_at, is_lifecycle) "
                "values ('intruder-0', 'secret_write', now(), true)"
            )

    assert asyncio.run(read_only_setting()) == "on"
    with pytest.raises(psycopg.errors.ReadOnlySqlTransaction):
        asyncio.run(attempt_insert())
    # Control: the same role, on an ordinary connection, may write — the refusal above is
    # the read-only transaction and nothing else.
    with psycopg.connect(audit_db["dsn"], autocommit=True) as connection:
        connection.execute(
            "insert into vault_audit.audit_events (stream_entry_id, event_type, occurred_at, is_lifecycle) "
            "values ('control-0', 'secret_write', now() - interval '400 days', true)"
        )
        connection.execute("delete from vault_audit.audit_events where stream_entry_id = 'control-0'")
        assert connection.execute(
            "select count(*) from vault_audit.audit_events where stream_entry_id = 'intruder-0'"
        ).fetchone()[0] == 0


def _walk(client: AdminClient, **params: Any) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    cursor = None
    while True:
        response = client.get(f"{API_PREFIX}/audit", params={**params, **({"cursor": cursor} if cursor else {})})
        assert response.status_code == 200, response.text
        assert response.headers["cache-control"] == "no-store"
        page = response.json()
        items.extend(page["items"])
        cursor = page["next_cursor"]
        if cursor is None:
            return items


def test_audit_search_pages_by_time_then_stream_id_without_repeats_or_gaps(
    audit_db: dict[str, Any], real_redis_urls: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    with _app_client(audit_db, real_redis_urls, monkeypatch) as base_url:
        client = AdminClient(base_url).signed_in()
        # limit=7 puts a page boundary between 2-0 and 1-0, which share an occurred_at.
        for limit in (2, 7, 200):
            assert [item["stream_entry_id"] for item in _walk(client, limit=limit)] == NEWEST_FIRST, limit
        first_page = client.get(f"{API_PREFIX}/audit", params={"limit": 7}).json()
        assert first_page["items"][-1]["stream_entry_id"] == "2-0" and first_page["next_cursor"]


SEARCH_FILTER_CASES = [
    ({"env": "dev"}, ["8-0", "3-0", "2-0", "1-0"]),
    ({"service": "wmah-data"}, ["6-0", "4-0", "9-0"]),  # 4-0 by its list prefix
    ({"path": DEMO}, ["3-0", "2-0", "1-0"]),
    ({"actor": "alice"}, ["5-0", "3-0", "2-0", "1-0"]),
    ({"action": "read_access"}, ["6-0", "5-0", "4-0", "3-0", "9-0"]),
    ({"operation": "reveal"}, ["3-0"]),
    ({"result": "denied"}, ["7-0"]),
    ({"action": "read_access", "actor": "alice"}, ["5-0", "3-0"]),
    ({"since": (NOW - timedelta(minutes=65)).isoformat()}, ["8-0", "7-0", "6-0"]),
    ({"until": (NOW - timedelta(minutes=65)).isoformat()}, ["5-0", "4-0", "3-0", "2-0", "1-0", "9-0"]),
    # The runners' routine reads set aside (kv#135): 6-0 and 9-0 go; 7-0, refused, stays.
    ({"hide_runner_reads": "1"}, ["8-0", "7-0", "5-0", "4-0", "3-0", "2-0", "1-0"]),
]


@pytest.mark.parametrize(("params", "expected"), SEARCH_FILTER_CASES)
def test_audit_search_filters(
    audit_db: dict[str, Any],
    real_redis_urls: dict[str, str],
    monkeypatch: pytest.MonkeyPatch,
    params: dict[str, str],
    expected: list[str],
) -> None:
    with _app_client(audit_db, real_redis_urls, monkeypatch) as base_url:
        client = AdminClient(base_url).signed_in()
        assert [item["stream_entry_id"] for item in _walk(client, limit=2, **params)] == expected


def test_audit_items_carry_reason_provenance_and_the_own_secret_mark(
    audit_db: dict[str, Any], real_redis_urls: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    with _app_client(audit_db, real_redis_urls, monkeypatch) as base_url:
        client = AdminClient(base_url).signed_in()
        by_id = {item["stream_entry_id"]: item for item in _walk(client)}
        bad_cursor = client.get(f"{API_PREFIX}/audit", params={"cursor": "not-a-cursor"})
        naive = client.get(f"{API_PREFIX}/audit", params={"since": "2026-10-01T00:00:00"})
        zero = client.get(f"{API_PREFIX}/audit", params={"limit": 0})
    reveal = by_id["3-0"]
    assert reveal["reason"] == "INC-1 checked the rotated token"
    assert (reveal["provenance"], reveal["operation"], reveal["outcome"]) == ("admin_ui", "reveal", "authorized")
    assert by_id["4-0"]["provenance"] is None and by_id["4-0"]["can_decrypt"] is False
    assert by_id["7-0"]["can_decrypt"] is None
    assert [i for i, item in by_id.items() if item["own_secret"]] == ["8-0"]
    assert bad_cursor.status_code == 400 and bad_cursor.json()["error"] == "invalid_cursor"
    assert naive.status_code == 400 and naive.json()["error"] == "invalid_time"
    assert zero.status_code == 422


def test_overview_counts_secrets_from_redis_and_ports_the_audit_kpis(
    audit_db: dict[str, Any], real_redis_urls: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    redis_backend = RealBackend(real_redis_urls)
    redis_backend.reset()
    seed_key = b"0123456789abcdef0123456789abcdef"
    redis_backend.seed(seed_key, DEMO, "CANARY-overview-v1", "v1", activate=True)
    redis_backend.seed(seed_key, DEMO, "CANARY-overview-v2", "v2", activate=False)
    redis_backend.seed(seed_key, "dev/wmah-batch/DSN", "CANARY-overview-batch", "b1", activate=False)
    redis_backend.seed(seed_key, OWN, "CANARY-overview-own", "w1", activate=True)
    with _app_client(audit_db, real_redis_urls, monkeypatch) as base_url:
        client = AdminClient(base_url).signed_in()
        before = len(redis_backend.entries())
        response = client.get(f"{API_PREFIX}/overview")
    assert response.status_code == 200, response.text
    assert "CANARY-overview" not in response.text
    body = response.json()
    assert body["master_key_source"] == "disabled"
    assert body["inventory"] == {
        "secrets": 3,
        "services": 3,
        "versions": 4,
        "without_active_version": 1,
        "own_secrets": 1,
    }
    assert body["audit"] == {
        "total": 9,
        "lifecycle": 3,
        "access": 6,
        "read_access_24h": 4,
        "keyed_24h": 5,
        # 4-0 only: the CLI's keyless list has provenance NULL, which `<> 'admin_ui'` would
        # have dropped along with this app's own 5-0.
        "keyless_24h": 1,
        "keyless_admin_ui_24h": 1,
        "unobserved_24h": 1,
        "denied": 1,
        "decrypt_failures": 0,
        # The same signals over every row kept: 9-0 (30 h old) is the second keyless read.
        "keyless": 2,
        "keyless_admin_ui": 1,
        "read_access": 5,
        "keyed": 5,
        "unobserved": 1,
        "denied_24h": 1,
        "decrypt_failures_24h": 0,
    }
    assert body["read_access_by_provenance"] == [
        {"provenance": "admin_ui", "events": 2},
        {"provenance": "batch_bootstrap", "events": 2},
        {"provenance": None, "events": 1},
    ]
    own = body["own_secret_writes"]
    assert own["total"] == 1
    assert [(w["secret_path"], w["actor"], w["event_type"]) for w in own["recent"]] == [
        (OWN, "bob", "secret_write")
    ]
    # The newest first, 5-0 (this app's own list) left out; the CLI's list, 4-0, stays, and
    # so do this app's reveal and changes.
    assert [event["stream_entry_id"] for event in body["recent_events"]] == [
        "8-0", "7-0", "6-0", "4-0", "3-0", "2-0",
    ]
    assert body["recent_events"][3] == {
        "stream_entry_id": "4-0",
        "event_type": "read_access",
        "operation": "list",
        "occurred_at": body["recent_events"][3]["occurred_at"],
        "secret_path": None,
        "prefix": "prod/wmah-data",
        "actor": None,
        "provenance": None,
    }
    # The Redis half is an inventory read like any other: one list, one inspect per path.
    new = redis_backend.entries()[before:]
    assert [e["operation"] for e in new] == ["list", "inspect", "inspect", "inspect"]
    assert all(e["actor"] == OPERATOR and e["provenance"] == "admin_ui" for e in new)


# Each figure the ledger adds, against the one it sits beside in the other column.
WINDOW_COUNTERPARTS = {
    "keyless": "keyless_24h",
    "keyless_admin_ui": "keyless_admin_ui_24h",
    "read_access": "read_access_24h",
    "keyed": "keyed_24h",
    "unobserved": "unobserved_24h",
    "denied_24h": "denied",
    "decrypt_failures_24h": "decrypt_failures",
}


def test_overview_splits_24h_from_all_time(audit_db: dict[str, Any]) -> None:
    # With ROWS alone five of the seven new figures equal their counterparts, so a query
    # that counted the wrong window would still match the exact dict above. These rows put
    # every signal on both sides of the window.
    now = datetime.now(timezone.utc)
    old = now - timedelta(hours=30)
    rows = [
        ("split-keyed-0", "read_access", old, DATA, "rv1", "batch_bootstrap", "read", None, None, "ok", False, True, None),
        ("split-unobserved-0", "read_access", old, DATA, "rv1", "batch_bootstrap", "read", None, None, "ok", False, None, None),
        ("split-admin-0", "read_access", old, None, None, "admin_ui", "list", None, "alice", "ok", False, False, None),
        ("split-denied-0", "permission_denied", old, "prod/wm-lag/X", "", "gateway_bootstrap", "read", "", None, "denied", False, None, None),
        ("split-decrypt-0", "decrypt_failure", old, DATA, "rv1", "batch_bootstrap", "read", None, None, "decrypt_failed", False, True, None),
        ("split-decrypt-1", "decrypt_failure", now - timedelta(hours=1), DATA, "rv1", "batch_bootstrap", "read", None, None, "decrypt_failed", False, True, None),
    ]
    placeholders = ", ".join(["%s"] * len(COLUMNS))
    with psycopg.connect(audit_db["dsn"], autocommit=True) as connection:
        try:
            for row in rows:
                connection.execute(
                    f"insert into vault_audit.audit_events ({', '.join(COLUMNS)}) values ({placeholders})",
                    row,
                )
            counts = asyncio.run(AuditReader(audit_db["dsn"]).overview())["counts"]
        finally:
            connection.execute(
                "delete from vault_audit.audit_events where stream_entry_id = any(%s)",
                ([row[0] for row in rows],),
            )
    for figure, counterpart in WINDOW_COUNTERPARTS.items():
        assert counts[figure] > 0, (figure, counts)
        assert counts[figure] != counts[counterpart], (figure, counterpart, counts)


def test_the_overview_serves_the_whole_second_its_24h_column_ends_at(
    audit_db: dict[str, Any], real_redis_urls: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    with _app_client(audit_db, real_redis_urls, monkeypatch) as base_url:
        client = AdminClient(base_url).signed_in()
        before = datetime.now(timezone.utc)
        response = client.get(f"{API_PREFIX}/overview")
        after = datetime.now(timezone.utc)
    assert response.status_code == 200, response.text
    body = response.json()
    counted_at = datetime.fromisoformat(body["audit_counted_at"])
    assert counted_at.tzinfo is not None and counted_at.microsecond == 0
    # Cut to the second, so it may sit before `before` within that second, never after `after`.
    assert before.replace(microsecond=0) <= counted_at <= after
    window = body["audit_window"]
    assert window["until"] == body["audit_counted_at"]
    assert datetime.fromisoformat(window["since"]) == counted_at - timedelta(
        hours=OVERVIEW_WINDOW_HOURS
    )
    # Served beside the figures, not among them.
    assert not {"counted_at", "window_since"} & body["audit"].keys()


BOUNDARY_PATH = "test/window/BOUNDARY"
# Each action the audit search can reproduce, the ledger figure that counts it, and the
# outcome its events carry.
WINDOW_ACTIONS = {
    "permission_denied": ("denied_24h", "denied"),
    "decrypt_failure": ("decrypt_failures_24h", "decrypt_failed"),
    "read_access": ("read_access_24h", "ok"),
}


def _boundary_rows(target: datetime) -> list[tuple[Any, ...]]:
    """Per action: one row at the window's end, one at its start, one half a second before."""
    start = target - timedelta(hours=OVERVIEW_WINDOW_HOURS)
    return [
        (f"window-{action}-{label}", action, at, BOUNDARY_PATH, "v1", "batch_bootstrap", "read", None, None, outcome, False, None, None)
        for action, (_figure, outcome) in WINDOW_ACTIONS.items()
        for label, at in (("end", target), ("start", start), ("before", start - timedelta(milliseconds=500)))
    ]


def test_the_24h_column_counts_one_closed_window_the_search_reproduces(
    audit_db: dict[str, Any], real_redis_urls: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    overview = f"{API_PREFIX}/overview"
    with psycopg.connect(audit_db["dsn"], autocommit=True) as connection, _app_client(
        audit_db, real_redis_urls, monkeypatch
    ) as base_url:
        client = AdminClient(base_url).signed_in()
        try:
            # One retry: the request can land in the second after the one waited for.
            for _attempt in range(2):
                # A whole second of PostgreSQL's clock, two ahead: the rows go in before it
                # starts, and the overview is read as soon as it does.
                target = connection.execute(
                    "select date_trunc('second', clock_timestamp()) + interval '2 seconds'"
                ).fetchone()[0]
                _insert(connection, _boundary_rows(target))
                deadline = time.monotonic() + 5
                while (
                    connection.execute("select date_trunc('second', clock_timestamp())").fetchone()[0]
                    < target
                ):
                    assert time.monotonic() < deadline, "PostgreSQL's clock never reached the target"
                    time.sleep(0.02)
                response = client.get(overview)
                assert response.status_code == 200, response.text
                body = response.json()
                if datetime.fromisoformat(body["audit_counted_at"]) == target:
                    break
                connection.execute(
                    "delete from vault_audit.audit_events where secret_path = %s", (BOUNDARY_PATH,)
                )
            assert datetime.fromisoformat(body["audit_counted_at"]) == target
            window = body["audit_window"]
            assert datetime.fromisoformat(window["since"]) == target - timedelta(
                hours=OVERVIEW_WINDOW_HOURS
            )
            for action, (figure, _outcome) in WINDOW_ACTIONS.items():
                # The window counted here from the target alone, independent of the app.
                expected = connection.execute(
                    "select count(*) from vault_audit.audit_events "
                    "where event_type = %s and occurred_at >= %s and occurred_at < %s",
                    (action, target - timedelta(hours=OVERVIEW_WINDOW_HOURS), target),
                ).fetchone()[0]
                assert body["audit"][figure] == expected, (figure, body["audit"])
                # The served bounds, sent back unchanged, list exactly the rows it counted.
                listed = _walk(
                    client,
                    limit=AUDIT_PAGE_MAX_LIMIT,
                    action=action,
                    since=window["since"],
                    until=window["until"],
                )
                assert len(listed) == body["audit"][figure], action
                # Of the three boundary rows only the one at the window's start is inside.
                assert [
                    item["stream_entry_id"] for item in listed if item["secret_path"] == BOUNDARY_PATH
                ] == [f"window-{action}-start"]
        finally:
            connection.execute(
                "delete from vault_audit.audit_events where secret_path = %s", (BOUNDARY_PATH,)
            )


def test_the_overview_counts_are_one_row_with_both_bounds_on_an_empty_table(
    audit_db: dict[str, Any],
) -> None:
    # No GROUP BY: with no row to count the statement still returns its one row, bounds
    # included, and overview() reads the window from it. Emptied inside a transaction that
    # is rolled back, so the other tests keep their rows.
    params = {"window_hours": OVERVIEW_WINDOW_HOURS, "admin_provenance": ADMIN_PROVENANCE}
    with psycopg.connect(audit_db["dsn"], row_factory=psycopg.rows.dict_row) as connection:
        try:
            connection.execute("delete from vault_audit.audit_events")
            rows = connection.execute(_OVERVIEW_COUNTS_SQL, params).fetchall()
        finally:
            connection.rollback()
    assert len(rows) == 1, rows
    figures = dict(rows[0])
    counted_at = figures.pop("counted_at")
    assert counted_at.tzinfo is not None and counted_at.microsecond == 0
    assert figures.pop("window_since") == counted_at - timedelta(hours=OVERVIEW_WINDOW_HOURS)
    assert figures and set(figures.values()) == {0}, figures


# --- audit buckets (kv#107) ---------------------------------------------------------------

BUCKETS = f"{API_PREFIX}/audit/buckets"
PATH_SERIES = f"{API_PREFIX}/audit/path-series"
# How each bucketed route says how many buckets it cut the window into.
BUCKET_ROUTES = {
    BUCKETS: lambda body: len(body["buckets"]),
    PATH_SERIES: lambda body: body["bucket_count"],
}
# (how far back since is, how far ahead until is, bucket_seconds), around NOW.
BUCKET_WINDOWS = [
    (timedelta(hours=3), timedelta(minutes=5), 300),
    (timedelta(hours=48), timedelta(hours=1), 3600),
    (timedelta(days=7), timedelta(hours=1), 21600),
]
NON_TIME_FILTERS = [
    params for params, _ in SEARCH_FILTER_CASES if not {"since", "until"} & params.keys()
]
BUCKET_COUNTS = (
    "events", "denied", "decrypt_failures", "read_access", "keyless", "reads", "changes",
)


def _buckets(client: AdminClient, route: str = BUCKETS, **params: Any) -> dict[str, Any]:
    response = client.get(route, params=params)
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    return response.json()


def _insert(connection: Any, rows: list[tuple[Any, ...]]) -> None:
    placeholders = ", ".join(["%s"] * len(COLUMNS))
    for row in rows:
        connection.execute(
            f"insert into vault_audit.audit_events ({', '.join(COLUMNS)}) values ({placeholders})",
            row,
        )


@pytest.mark.parametrize("params", NON_TIME_FILTERS)
def test_audit_buckets_sum_to_the_search_count(
    audit_db: dict[str, Any],
    real_redis_urls: dict[str, str],
    monkeypatch: pytest.MonkeyPatch,
    params: dict[str, str],
) -> None:
    # The two share one clause builder; this is the proof a bar counts what the table lists.
    assert len(NON_TIME_FILTERS) == len(SEARCH_FILTER_CASES) - 2
    with _app_client(audit_db, real_redis_urls, monkeypatch) as base_url:
        client = AdminClient(base_url).signed_in()
        for back, ahead, step in BUCKET_WINDOWS:
            window = {"since": (NOW - back).isoformat(), "until": (NOW + ahead).isoformat()}
            body = _buckets(client, **params, **window, bucket_seconds=step)
            listed = _walk(client, limit=AUDIT_PAGE_MAX_LIMIT, **params, **window)
            assert listed, (params, step)
            assert sum(bucket["events"] for bucket in body["buckets"]) == len(listed), (params, step)
            assert len(body["buckets"]) == math.ceil((back + ahead).total_seconds() / step)


def test_audit_buckets_split_and_zero_fill(
    audit_db: dict[str, Any], real_redis_urls: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    # ROWS hold no decrypt failure; this one puts every count on some bar, between empty ones.
    own = ("buckets-decrypt-0", "decrypt_failure", NOW - timedelta(minutes=105), DATA, "rv1", "batch_bootstrap", "read", None, None, "decrypt_failed", False, True, None)
    since = NOW - timedelta(minutes=130)
    until = NOW - timedelta(minutes=30)
    step = timedelta(minutes=10)
    with psycopg.connect(audit_db["dsn"], autocommit=True) as connection:
        try:
            _insert(connection, [own])
            with _app_client(audit_db, real_redis_urls, monkeypatch) as base_url:
                client = AdminClient(base_url).signed_in()
                body = _buckets(
                    client,
                    since=since.isoformat(),
                    until=until.isoformat(),
                    bucket_seconds=int(step.total_seconds()),
                )
        finally:
            connection.execute(
                "delete from vault_audit.audit_events where stream_entry_id = %s", (own[0],)
            )
    assert datetime.fromisoformat(body["since"]) == since
    assert datetime.fromisoformat(body["until"]) == until
    assert body["bucket_seconds"] == step.total_seconds()
    # Contiguous starts from since, each one present whether or not a row falls in it.
    starts = [datetime.fromisoformat(bucket["start"]) for bucket in body["buckets"]]
    assert starts == [since + index * step for index in range(10)]
    # BUCKET_COUNTS per bar; a start is inclusive.
    assert [tuple(bucket[name] for name in BUCKET_COUNTS) for bucket in body["buckets"]] == [
        (0, 0, 0, 0, 0, 0, 0),
        (2, 0, 0, 0, 0, 0, 2),  # 2-0 and 1-0, at TIE
        (1, 0, 1, 0, 0, 0, 0),  # this test's decrypt failure, no read though its operation is
        (0, 0, 0, 0, 0, 0, 0),
        (1, 0, 0, 1, 0, 0, 0),  # 3-0, a keyed reveal — no value read by a program
        (1, 0, 0, 1, 1, 0, 0),  # 4-0, the CLI's keyless list (provenance NULL)
        (1, 0, 0, 1, 0, 0, 0),  # 5-0, this app's keyless list — not counted as keyless
        (1, 0, 0, 1, 0, 1, 0),  # 6-0, a value read
        (1, 1, 0, 0, 0, 0, 0),  # 7-0, permission_denied
        (1, 0, 0, 0, 0, 0, 1),  # 8-0
    ]
    # The newest row replicated at all, whatever the window: 8-0.
    assert datetime.fromisoformat(body["latest_event_at"]) == ROWS[0][2]


def test_audit_buckets_do_not_touch_the_vault(
    audit_db: dict[str, Any], real_redis_urls: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    redis_backend = RealBackend(real_redis_urls)
    window = {"since": (NOW - timedelta(days=7)).isoformat(), "until": NOW.isoformat()}
    with _app_client(audit_db, real_redis_urls, monkeypatch) as base_url:
        client = AdminClient(base_url).signed_in()
        before = len(redis_backend.entries())
        _buckets(client, **window, bucket_seconds=21600)
        _buckets(client, **window, bucket_seconds=3600, env="dev", action="read_access")
        after_buckets = len(redis_backend.entries())
        # Control: an inventory read is a vault read, and this measurement sees it.
        assert client.get(f"{API_PREFIX}/inventory").status_code == 200
        after_inventory = len(redis_backend.entries())
    assert after_buckets == before
    assert after_inventory > before


@pytest.mark.parametrize("route", list(BUCKET_ROUTES))
def test_audit_buckets_refuse_bad_requests(
    audit_db: dict[str, Any],
    real_redis_urls: dict[str, str],
    monkeypatch: pytest.MonkeyPatch,
    route: str,
) -> None:
    # /audit/path-series shares the window rules with /audit/buckets (kv#115), and their order.
    until = NOW
    hour = {"since": (until - timedelta(hours=1)).isoformat(), "until": until.isoformat()}
    widest = timedelta(seconds=AUDIT_BUCKET_MIN_SECONDS * AUDIT_BUCKETS_MAX)
    with _app_client(audit_db, real_redis_urls, monkeypatch) as base_url:
        anonymous = AdminClient(base_url).get(route, params={**hour, "bucket_seconds": 300})
        client = AdminClient(base_url).signed_in()

        def get(**params: Any) -> Any:
            return client.get(route, params=params)

        refusals = {
            "missing since": (get(until=until.isoformat(), bucket_seconds=300), 422, "invalid_request"),
            "missing until": (get(since=hour["since"], bucket_seconds=300), 422, "invalid_request"),
            "missing step": (get(**hour), 422, "invalid_request"),
            "step under the minimum": (
                get(**hour, bucket_seconds=AUDIT_BUCKET_MIN_SECONDS - 1), 422, "invalid_request"
            ),
            "naive since": (
                get(since="2026-10-01T00:00:00", until=until.isoformat(), bucket_seconds=300),
                400,
                "invalid_time",
            ),
            "naive until": (
                get(since=hour["since"], until="2099-10-01T00:00:00", bucket_seconds=300),
                400,
                "invalid_time",
            ),
            "until before since": (
                get(since=hour["until"], until=hour["since"], bucket_seconds=300), 400, "invalid_range"
            ),
            "empty window": (
                get(since=hour["since"], until=hour["since"], bucket_seconds=300), 400, "invalid_range"
            ),
            "step longer than the window": (
                get(**hour, bucket_seconds=3600 + AUDIT_BUCKET_MIN_SECONDS), 400, "invalid_range"
            ),
            "one bucket too many": (
                get(
                    since=(until - widest - timedelta(seconds=1)).isoformat(),
                    until=until.isoformat(),
                    bucket_seconds=AUDIT_BUCKET_MIN_SECONDS,
                ),
                400,
                "too_many_buckets",
            ),
            # Precedence: a naive bound is refused before the window is measured at all.
            "naive since over one bucket too many": (
                get(
                    since=(until - widest - timedelta(seconds=1)).replace(tzinfo=None).isoformat(),
                    until=until.isoformat(),
                    bucket_seconds=AUDIT_BUCKET_MIN_SECONDS,
                ),
                400,
                "invalid_time",
            ),
        }
        if route == BUCKETS:
            # The path series takes no filter, so there is none to carry a NUL.
            refusals["NUL in a filter"] = (
                get(**hour, bucket_seconds=300, actor="alice\x00"), 400, "invalid_filter"
            )
        # The edges that pass: a step equal to the window, and exactly the most buckets.
        one_bar = _buckets(client, route, **hour, bucket_seconds=3600)
        most = _buckets(
            client,
            route,
            since=(until - widest).isoformat(),
            until=until.isoformat(),
            bucket_seconds=AUDIT_BUCKET_MIN_SECONDS,
        )
    assert anonymous.status_code == 401 and anonymous.json()["error"] == "unauthenticated"
    assert anonymous.headers["cache-control"] == "no-store"
    for case, (response, status, code) in refusals.items():
        assert (response.status_code, response.json()["error"]) == (status, code), case
        assert response.headers["cache-control"] == "no-store", case
    assert BUCKET_ROUTES[route](one_bar) == 1
    assert BUCKET_ROUTES[route](most) == AUDIT_BUCKETS_MAX


# --- runners' routine reads set aside (kv#135) ---------------------------------------------

# Written out here, not imported: the test pins which provenances count as a runner's.
RUNNER_PROVENANCES = ("gateway_bootstrap", "batch_bootstrap")
HIDE_AT = NOW + timedelta(hours=2)  # newer than every other row, so no other window sees them
HIDE_PATH = "test/hide/RUNNER_READS"
# (id, event type, provenance, operation), a second apart, the first the newest.
HIDE_KINDS = [
    ("hide-batch-read", "read_access", "batch_bootstrap", "read"),
    ("hide-gateway-read", "read_access", "gateway_bootstrap", "read"),
    ("keep-runner-refused", "permission_denied", "gateway_bootstrap", "read"),
    ("keep-cli-read", "read_access", None, "read"),
    ("keep-runner-no-operation", "read_access", "batch_bootstrap", None),
    ("keep-runner-list", "read_access", "batch_bootstrap", "list"),
    ("keep-admin-read", "read_access", ADMIN_PROVENANCE, "read"),
]
HIDE_ROWS = [
    (
        entry, action, HIDE_AT - timedelta(seconds=index), HIDE_PATH, "v1", provenance,
        operation, None, None, "denied" if action == "permission_denied" else "ok",
        False, True, None,
    )
    for index, (entry, action, provenance, operation) in enumerate(HIDE_KINDS)
]
# A runner read on another path in the same minutes: the count must keep the path filter.
HIDE_OTHER_PATH_ROW = (
    "other-path-batch-read", "read_access", HIDE_AT, "test/hide/OTHER", "v1", "batch_bootstrap",
    "read", None, None, "ok", False, True, None,
)


def test_the_runner_read_switch_takes_only_0_or_1_and_keeps_sign_in(
    audit_db: dict[str, Any], real_redis_urls: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    hour = {"since": (NOW - timedelta(hours=1)).isoformat(), "until": NOW.isoformat()}
    routes = {f"{API_PREFIX}/audit": {}, BUCKETS: {**hour, "bucket_seconds": 300}}
    refused = "yes-please"
    with _app_client(audit_db, real_redis_urls, monkeypatch) as base_url:
        anonymous = AdminClient(base_url)
        client = AdminClient(base_url).signed_in()
        for route, params in routes.items():
            for value in ("1", refused):
                response = anonymous.get(route, params={**params, "hide_runner_reads": value})
                refusal = (response.status_code, response.json()["error"])
                assert refusal == (401, "unauthenticated"), (route, value)
            for value in ("0", "1"):
                response = client.get(route, params={**params, "hide_runner_reads": value})
                assert response.status_code == 200, (route, value, response.text)
            for value in ("true", "2", "", refused):
                response = client.get(route, params={**params, "hide_runner_reads": value})
                refusal = (response.status_code, response.json()["error"])
                assert refusal == (422, "invalid_request"), (route, value)
                assert response.headers["cache-control"] == "no-store", (route, value)
                # The fixed message only: what was sent is not handed back.
                assert refused not in response.text, route


def test_the_runner_read_switch_keeps_refusals_cli_reads_and_rows_without_an_operation(
    audit_db: dict[str, Any], real_redis_urls: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    window = {
        "since": (HIDE_AT - timedelta(minutes=5)).isoformat(),
        "until": (HIDE_AT + timedelta(minutes=5)).isoformat(),
    }
    with psycopg.connect(audit_db["dsn"], autocommit=True) as connection:
        try:
            _insert(connection, [*HIDE_ROWS, HIDE_OTHER_PATH_ROW])
            with _app_client(audit_db, real_redis_urls, monkeypatch) as base_url:
                client = AdminClient(base_url).signed_in()
                shown = _walk(client, limit=2, path=HIDE_PATH, hide_runner_reads="1")
                every = _walk(client, limit=2, path=HIDE_PATH, hide_runner_reads="0")
                bars = _buckets(
                    client, path=HIDE_PATH, **window, bucket_seconds=60, hide_runner_reads="1"
                )
        finally:
            _delete_rows(connection, [*HIDE_ROWS, HIDE_OTHER_PATH_ROW])
    kept = [entry for entry, *_ in HIDE_KINDS if entry.startswith("keep-")]
    # A NULL provenance (the CLI) or a NULL operation must not make a row vanish.
    assert [item["stream_entry_id"] for item in shown] == kept
    assert [item["stream_entry_id"] for item in every] == [entry for entry, *_ in HIDE_KINDS]
    assert sum(bucket["events"] for bucket in bars["buckets"]) == len(kept)
    assert bars["hidden_runner_reads"] == len(HIDE_KINDS) - len(kept) == 2


def test_the_hidden_runner_read_count_is_what_postgresql_counts(
    audit_db: dict[str, Any], real_redis_urls: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    # The pin above is the app's list: a new runner provenance must be decided here too.
    assert tuple(RUNNER_PROVENANCE_TO_PRINCIPAL_ENV) == RUNNER_PROVENANCES
    filters: list[tuple[dict[str, str], str, tuple[Any, ...]]] = [
        ({}, "", ()),
        ({"path": DATA}, " and secret_path = %s", (DATA,)),
    ]
    with psycopg.connect(audit_db["dsn"], autocommit=True) as connection:
        with _app_client(audit_db, real_redis_urls, monkeypatch) as base_url:
            client = AdminClient(base_url).signed_in()
            # Off by default: the search and the buckets the overview and the UI read today.
            assert _walk(client, limit=AUDIT_PAGE_MAX_LIMIT) == _walk(
                client, limit=AUDIT_PAGE_MAX_LIMIT, hide_runner_reads="0"
            )
            for back, ahead, step in BUCKET_WINDOWS:
                since, until = NOW - back, NOW + ahead
                window = {"since": since.isoformat(), "until": until.isoformat()}
                for params, extra_sql, extra_args in filters:
                    counted = connection.execute(
                        "select count(*) from vault_audit.audit_events"
                        " where event_type = 'read_access' and operation = 'read'"
                        " and provenance = any(%s) and occurred_at >= %s and occurred_at < %s"
                        + extra_sql,
                        (list(RUNNER_PROVENANCES), since, until, *extra_args),
                    ).fetchone()[0]
                    case = (params, step)
                    assert counted > 0, case  # a 0 = 0 would prove nothing
                    asked = {**params, **window, "bucket_seconds": step}
                    default = _buckets(client, **asked)
                    off = _buckets(client, **asked, hide_runner_reads="0")
                    on = _buckets(client, **asked, hide_runner_reads="1")
                    assert "hidden_runner_reads" not in default and default == off, case
                    assert on["hidden_runner_reads"] == counted, case
                    shown, every = (
                        sum(bucket["events"] for bucket in body["buckets"]) for body in (on, off)
                    )
                    assert shown + counted == every, case
                    listed = _walk(
                        client, limit=AUDIT_PAGE_MAX_LIMIT, **params, **window, hide_runner_reads="1"
                    )
                    assert len(listed) == shown, case


DST_PATH = "test/dst/STRIDE"
# US daylight time ends 2026-11-01T06:00Z: in America/New_York that calendar day is 25 hours.
DST_ROWS = [
    (f"dst-{index}", "secret_activate", at, DST_PATH, "v1", "admin_ui", None, None, "alice", "ok", True, True, None)
    for index, at in enumerate(
        (
            datetime(2026, 10, 31, 12, 0, tzinfo=timezone.utc),
            datetime(2026, 11, 1, 5, 30, tzinfo=timezone.utc),
            datetime(2026, 11, 1, 6, 30, tzinfo=timezone.utc),
            datetime(2026, 11, 2, 12, 0, tzinfo=timezone.utc),
        ),
        start=1,
    )
]


def test_audit_buckets_daily_stride_across_dst(audit_db: dict[str, Any]) -> None:
    # A session in a DST zone, set through the libpq URI's `options` (the lane's postgres:17
    # has no pgbouncer to drop it). A calendar-day stride would put the 4th start at
    # 2026-11-02T01:00Z there; date_bin steps exact seconds.
    reader = AuditReader(audit_db["dsn"] + "?options=-c%20TimeZone%3DAmerica%2FNew_York")
    since = datetime(2026, 10, 30, tzinfo=timezone.utc)
    until = datetime(2026, 11, 3, tzinfo=timezone.utc)
    day = timedelta(seconds=86400)

    async def session_zone() -> str:
        async with reader.read_only_connection() as connection:
            row = await (await connection.execute("show timezone")).fetchone()
            return str(next(iter(row.values())))

    with psycopg.connect(audit_db["dsn"], autocommit=True) as connection:
        try:
            _insert(connection, DST_ROWS)
            assert asyncio.run(session_zone()) == "America/New_York"
            body = asyncio.run(
                reader.buckets(
                    AuditBucketsQuery(
                        since=since, until=until, bucket_seconds=int(day.total_seconds()), path=DST_PATH
                    )
                )
            )
            listed = asyncio.run(
                reader.search(
                    AuditFilters(limit=AUDIT_PAGE_MAX_LIMIT, path=DST_PATH, since=since, until=until)
                )
            )["items"]
        finally:
            connection.execute(
                "delete from vault_audit.audit_events where stream_entry_id = any(%s)",
                ([row[0] for row in DST_ROWS],),
            )
    # In UTC before subtracting: two datetimes sharing one zone subtract as wall-clock times.
    starts = [bucket["start"].astimezone(timezone.utc) for bucket in body["buckets"]]
    assert len(starts) == 4
    assert starts[0] == since
    assert [later - earlier for earlier, later in zip(starts, starts[1:])] == [day, day, day]
    assert [bucket["events"] for bucket in body["buckets"]] == [0, 1, 2, 1]
    assert sum(bucket["events"] for bucket in body["buckets"]) == len(listed) == len(DST_ROWS)


# --- path series (kv#115) -----------------------------------------------------------------

# The lifecycle actions: what a path series counts as changes, one audit search each.
LIFECYCLE_ACTIONS = ("secret_write", "secret_activate", "secret_deactivate", "secret_delete")
SERIES_A = "test/series/A_TOKEN"
SERIES_B = "test/series/B_TOKEN"
SERIES_C = "test/series/C_TOKEN"
# A fixed window far before NOW, so the rows below are the only ones in it: 3.5 hours cut
# hourly, the last bucket half an hour long.
SERIES_SINCE = datetime(2025, 3, 3, tzinfo=timezone.utc)
SERIES_UNTIL = SERIES_SINCE + timedelta(hours=3, minutes=30)
SERIES_STEP = timedelta(hours=1)


def _series_at(hours: int, minutes: int = 0) -> datetime:
    return SERIES_SINCE + timedelta(hours=hours, minutes=minutes)


# C first, so the served order is the query's, not the insert's.
SERIES_ROWS = [
    # C: value reads at since (bucket 0), since + one step (1), until (outside) and in the
    # short last bucket (3).
    ("series-c-0", "read_access", SERIES_SINCE, SERIES_C, "v1", "batch_bootstrap", "read", None, None, "ok", False, True, None),
    ("series-c-1", "read_access", SERIES_SINCE + SERIES_STEP, SERIES_C, "v1", "batch_bootstrap", "read", None, None, "ok", False, True, None),
    ("series-c-2", "read_access", SERIES_UNTIL, SERIES_C, "v1", "batch_bootstrap", "read", None, None, "ok", False, True, None),
    ("series-c-3", "read_access", _series_at(3, 15), SERIES_C, "v1", "batch_bootstrap", "read", None, None, "ok", False, True, None),
    # A: value reads in buckets 0 and 2.
    ("series-a-read-0", "read_access", _series_at(0, 10), SERIES_A, "v1", "batch_bootstrap", "read", None, None, "ok", False, True, None),
    ("series-a-read-2", "read_access", _series_at(2, 10), SERIES_A, "v1", "gateway_bootstrap", "read", None, None, "ok", False, True, None),
    # A: every access kind that is not a value read — none of them is counted.
    ("series-a-inspect", "read_access", _series_at(1, 5), SERIES_A, None, "admin_ui", "inspect", None, "alice", "ok", False, False, None),
    ("series-a-reveal", "read_access", _series_at(1, 10), SERIES_A, "v1", "admin_ui", "reveal", None, "alice", "authorized", False, True, "INC-2 checked the series"),
    ("series-a-decrypt", "decrypt_failure", _series_at(3, 5), SERIES_A, "v1", "batch_bootstrap", "read", None, None, "decrypt_failed", False, True, None),
    ("series-a-denied", "permission_denied", _series_at(3, 10), SERIES_A, "", "gateway_bootstrap", "read", "", None, "denied", False, None, None),
    # A: one event of each lifecycle action, two of them in bucket 0.
    ("series-a-write", "secret_write", _series_at(0, 20), SERIES_A, "v2", "admin_ui", None, None, "alice", "ok", True, True, None),
    ("series-a-activate", "secret_activate", _series_at(0, 25), SERIES_A, "v2", "admin_ui", None, None, "alice", "ok", True, True, None),
    ("series-a-deactivate", "secret_deactivate", _series_at(1, 30), SERIES_A, "v2", "admin_ui", None, None, "alice", "ok", True, True, None),
    ("series-a-delete", "secret_delete", _series_at(3, 20), SERIES_A, None, None, None, None, "bob", "ok", True, None, None),
    # B: inspected only, so it has nothing counted and is absent.
    ("series-b-inspect", "read_access", _series_at(0, 30), SERIES_B, None, "admin_ui", "inspect", None, "alice", "ok", False, False, None),
    # A whole-inventory list names no path.
    ("series-list", "read_access", _series_at(0, 40), None, None, "admin_ui", "list", None, "alice", "ok", False, False, None),
]
SERIES_WINDOW = {
    "since": SERIES_SINCE.isoformat(),
    "until": SERIES_UNTIL.isoformat(),
    "bucket_seconds": int(SERIES_STEP.total_seconds()),
}


def _delete_rows(connection: Any, rows: list[tuple[Any, ...]]) -> None:
    connection.execute(
        "delete from vault_audit.audit_events where stream_entry_id = any(%s)",
        ([row[0] for row in rows],),
    )


def test_path_series_counts_value_reads_and_lifecycle_changes_per_path(
    audit_db: dict[str, Any], real_redis_urls: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    with psycopg.connect(audit_db["dsn"], autocommit=True) as connection:
        try:
            _insert(connection, SERIES_ROWS)
            newest = connection.execute(
                "select max(occurred_at) from vault_audit.audit_events"
            ).fetchone()[0]
            with _app_client(audit_db, real_redis_urls, monkeypatch) as base_url:
                client = AdminClient(base_url).signed_in()
                body = _buckets(client, PATH_SERIES, **SERIES_WINDOW)
        finally:
            _delete_rows(connection, SERIES_ROWS)
    assert datetime.fromisoformat(body["since"]) == SERIES_SINCE
    assert datetime.fromisoformat(body["until"]) == SERIES_UNTIL
    assert body["bucket_seconds"] == SERIES_STEP.total_seconds()
    assert body["bucket_count"] == math.ceil((SERIES_UNTIL - SERIES_SINCE) / SERIES_STEP) == 4
    # Ordered by path; B (inspected only) and the pathless list are absent.
    assert body["paths"] == [
        {"secret_path": SERIES_A, "reads": [1, 0, 1, 0], "changes": [2, 1, 0, 1]},
        {"secret_path": SERIES_C, "reads": [1, 1, 0, 1], "changes": [0, 0, 0, 0]},
    ]
    for series in body["paths"]:
        assert len(series["reads"]) == len(series["changes"]) == body["bucket_count"]
    # The newest row replicated at all, whatever the window.
    assert datetime.fromisoformat(body["latest_event_at"]) == newest


def test_path_series_sums_to_the_search_counts(
    audit_db: dict[str, Any], real_redis_urls: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    # Per path, the reads are what the search lists for action=read_access&operation=read,
    # and the changes what it lists for the four lifecycle actions together.
    windows = [SERIES_WINDOW] + [
        {
            "since": (NOW - back).isoformat(),
            "until": (NOW + ahead).isoformat(),
            "bucket_seconds": step,
        }
        for back, ahead, step in BUCKET_WINDOWS
    ]
    totals = {"reads": 0, "changes": 0}
    with psycopg.connect(audit_db["dsn"], autocommit=True) as connection:
        try:
            _insert(connection, SERIES_ROWS)
            with _app_client(audit_db, real_redis_urls, monkeypatch) as base_url:
                client = AdminClient(base_url).signed_in()
                for window in windows:
                    body = _buckets(client, PATH_SERIES, **window)
                    bounds = {"since": window["since"], "until": window["until"]}
                    assert body["paths"], window
                    for series in body["paths"]:
                        path = series["secret_path"]
                        reads = _walk(
                            client,
                            limit=AUDIT_PAGE_MAX_LIMIT,
                            path=path,
                            action="read_access",
                            operation="read",
                            **bounds,
                        )
                        changes = [
                            item
                            for action in LIFECYCLE_ACTIONS
                            for item in _walk(
                                client,
                                limit=AUDIT_PAGE_MAX_LIMIT,
                                path=path,
                                action=action,
                                **bounds,
                            )
                        ]
                        assert sum(series["reads"]) == len(reads), (window, path)
                        assert sum(series["changes"]) == len(changes), (window, path)
                        totals["reads"] += len(reads)
                        totals["changes"] += len(changes)
        finally:
            _delete_rows(connection, SERIES_ROWS)
    # Not vacuous: both counts were compared on rows that exist.
    assert totals["reads"] > 0 and totals["changes"] > 0, totals


def test_bucket_reads_and_changes_are_the_path_series_summed(
    audit_db: dict[str, Any], real_redis_urls: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    # The overview's chart and the inventory's 7일 활동 name the same two counts.
    with psycopg.connect(audit_db["dsn"], autocommit=True) as connection:
        try:
            _insert(connection, SERIES_ROWS)
            with _app_client(audit_db, real_redis_urls, monkeypatch) as base_url:
                client = AdminClient(base_url).signed_in()
                buckets = _buckets(client, **SERIES_WINDOW)["buckets"]
                paths = _buckets(client, PATH_SERIES, **SERIES_WINDOW)["paths"]
        finally:
            _delete_rows(connection, SERIES_ROWS)
    for name, expected in (("reads", [2, 1, 1, 1]), ("changes", [2, 1, 0, 1])):
        summed = [sum(column) for column in zip(*(series[name] for series in paths))]
        assert [bucket[name] for bucket in buckets] == summed == expected, name


RECENT_AT = NOW + timedelta(hours=1)  # newer than every other row
RECENT_PATH = "test/recent/EVENT"


def _recent_rows(
    kinds: list[tuple[str, str, str | None, str | None]],
) -> list[tuple[Any, ...]]:
    """(id, event type, provenance, operation) as rows a second apart, the first the newest.
    The secret_* events are lifecycle events, as the sink records them."""
    return [
        (
            entry, action, RECENT_AT - timedelta(seconds=index), RECENT_PATH, None, provenance,
            operation, None, None, "ok", action.startswith("secret_"), None, None,
        )
        for index, (entry, action, provenance, operation) in enumerate(kinds)
    ]


def test_recent_events_leave_out_only_this_apps_own_lookups(audit_db: dict[str, Any]) -> None:
    own = [
        (f"recent-own-{index}", "read_access", ADMIN_PROVENANCE, operation)
        for index, operation in enumerate(("list", "inspect") * RECENT_EVENTS_LIMIT)
    ]
    kept = [
        ("recent-reveal", "read_access", ADMIN_PROVENANCE, "reveal"),
        ("recent-refusal", "permission_denied", ADMIN_PROVENANCE, "inspect"),
        # NULL in either column: a condition that is NULL must not drop the row.
        ("recent-cli-list", "read_access", None, "list"),
        ("recent-no-operation", "read_access", ADMIN_PROVENANCE, None),
        ("recent-runner", "read_access", "batch_bootstrap", "inspect"),
        ("recent-write", "secret_write", ADMIN_PROVENANCE, None),
        ("recent-seventh", "read_access", "batch_bootstrap", "read"),
    ]
    assert len(kept) == RECENT_EVENTS_LIMIT + 1
    rows = _recent_rows(own + kept)
    with psycopg.connect(audit_db["dsn"], autocommit=True) as connection:
        try:
            _insert(connection, rows)
            body = asyncio.run(AuditReader(audit_db["dsn"]).overview())
        finally:
            _delete_rows(connection, rows)
    assert [event["stream_entry_id"] for event in body["recent_events"]] == [
        entry for entry, *_ in kept[:RECENT_EVENTS_LIMIT]
    ]


# Ids of one Redis stream millisecond (`<ms>-<seq>`, the ms of wmah-data R__comments.sql's
# example). The seqs cross 9 → 10, where text order and stream order part: as text "…-10"
# sorts before "…-9", though the stream added 10 after 9.
TIE_IDS_MS = 1752561234567
TIE_SEQS = range(5, 12)


def test_recent_events_and_the_search_list_rows_that_share_a_time_by_stream_entry_id_text(
    audit_db: dict[str, Any],
) -> None:
    # The order is kept, not chosen (kv#129): rows that share an occurred_at follow
    # stream_entry_id as text, not the order the stream recorded them in. The runbook says so,
    # and the search's keyset cursor compares the same (occurred_at, stream_entry_id).
    ids = [f"{TIE_IDS_MS}-{seq}" for seq in TIE_SEQS]
    assert len(ids) == RECENT_EVENTS_LIMIT + 1
    text_order = sorted(ids, reverse=True)
    stream_order = sorted(ids, key=lambda entry: tuple(map(int, entry.split("-"))), reverse=True)
    # Not vacuous: the two orders keep different rows as the newest RECENT_EVENTS_LIMIT (the list
    # then sorts what it kept, so only which rows are kept can tell the orders apart).
    assert set(text_order[:RECENT_EVENTS_LIMIT]) != set(stream_order[:RECENT_EVENTS_LIMIT])
    rows = [
        (
            entry, "read_access", RECENT_AT, RECENT_PATH, "v1", "batch_bootstrap", "read", None,
            None, "ok", False, True, None,
        )
        for entry in ids
    ]
    reader = AuditReader(audit_db["dsn"])
    with psycopg.connect(audit_db["dsn"], autocommit=True) as connection:
        try:
            _insert(connection, rows)
            body = asyncio.run(reader.overview())
            listed = asyncio.run(
                reader.search(
                    AuditFilters(
                        limit=len(rows), since=RECENT_AT, until=RECENT_AT + timedelta(seconds=1)
                    )
                )
            )["items"]
        finally:
            _delete_rows(connection, rows)
    recent = [event["stream_entry_id"] for event in body["recent_events"]]
    assert recent == text_order[:RECENT_EVENTS_LIMIT], "recent"
    assert [item["stream_entry_id"] for item in listed] == text_order, "search"


def test_the_event_lists_of_an_empty_table_are_empty(audit_db: dict[str, Any]) -> None:
    # The statement: emptied inside a transaction that is rolled back, as the counts test
    # above. overview(): on a copy of the migrated database that holds no row at all, which
    # the reader can only see committed — the own writes' total then falls back to 0.
    params = {
        "own_service": ADMIN_SERVICE_SEGMENT,
        "own_limit": OWN_SECRET_RECENT_LIMIT,
        "admin_provenance": ADMIN_PROVENANCE,
        "lookup_operations": list(ADMIN_LOOKUP_OPERATIONS),
        "recent_limit": RECENT_EVENTS_LIMIT,
    }
    with psycopg.connect(audit_db["dsn"], row_factory=psycopg.rows.dict_row) as connection:
        try:
            connection.execute("delete from vault_audit.audit_events")
            rows = connection.execute(_EVENT_LISTS_SQL, params).fetchall()
        finally:
            connection.rollback()
    assert rows == []

    empty = f"{DATABASE}_empty"
    maintenance = audit_db["superuser_dsn"].rsplit("/", 1)[0] + "/postgres"
    with psycopg.connect(maintenance, autocommit=True) as connection:
        connection.execute(f"create database {empty} template {DATABASE}")
    try:
        dsn = audit_db["dsn"].rsplit("/", 1)[0] + f"/{empty}"
        with psycopg.connect(dsn, autocommit=True) as connection:
            connection.execute("delete from vault_audit.audit_events")
        body = asyncio.run(AuditReader(dsn).overview())
    finally:
        with psycopg.connect(maintenance, autocommit=True) as connection:
            connection.execute(f"drop database if exists {empty} with (force)")
    assert body["own_secret_writes"] == {"total": 0, "recent": []}
    assert body["recent_events"] == []


DST_READ_PATH = "test/dst/SERIES"
DST_READ_ROWS = [
    (f"dst-read-{index}", "read_access", at, DST_READ_PATH, "v1", "batch_bootstrap", "read", None, None, "ok", False, True, None)
    for index, (_entry, _action, at, *_rest) in enumerate(DST_ROWS, start=1)
]


def test_path_series_daily_stride_across_dst(audit_db: dict[str, Any]) -> None:
    # The buckets' DST case (above), for the path series: in America/New_York a calendar-day
    # stride would start the 4th bucket at 2026-11-02T01:00Z and read [0, 1, 2, 0].
    reader = AuditReader(audit_db["dsn"] + "?options=-c%20TimeZone%3DAmerica%2FNew_York")
    since = datetime(2026, 10, 30, tzinfo=timezone.utc)
    until = datetime(2026, 11, 3, tzinfo=timezone.utc)
    day = timedelta(seconds=86400)

    async def session_zone() -> str:
        async with reader.read_only_connection() as connection:
            row = await (await connection.execute("show timezone")).fetchone()
            return str(next(iter(row.values())))

    with psycopg.connect(audit_db["dsn"], autocommit=True) as connection:
        try:
            _insert(connection, DST_READ_ROWS)
            assert asyncio.run(session_zone()) == "America/New_York"
            body = asyncio.run(
                reader.path_series(
                    since=since, until=until, bucket_seconds=int(day.total_seconds())
                )
            )
        finally:
            _delete_rows(connection, DST_READ_ROWS)
    assert body["bucket_count"] == 4
    by_path = {series["secret_path"]: series for series in body["paths"]}
    assert by_path[DST_READ_PATH] == {
        "secret_path": DST_READ_PATH,
        "reads": [0, 1, 2, 1],
        "changes": [0, 0, 0, 0],
    }


def test_path_series_of_a_window_without_counted_events_is_its_one_row(
    audit_db: dict[str, Any], real_redis_urls: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    # A window no row falls in still answers 200 with the statement's one row: the bucket
    # count and latest_event_at are there, and the path list is empty.
    since = datetime(2001, 1, 1, tzinfo=timezone.utc)
    until = since + timedelta(hours=6)
    with psycopg.connect(audit_db["dsn"], autocommit=True) as connection:
        newest = connection.execute(
            "select max(occurred_at) from vault_audit.audit_events"
        ).fetchone()[0]
        assert connection.execute(
            "select count(*) from vault_audit.audit_events "
            "where occurred_at >= %s and occurred_at < %s",
            (since, until),
        ).fetchone()[0] == 0
    with _app_client(audit_db, real_redis_urls, monkeypatch) as base_url:
        client = AdminClient(base_url).signed_in()
        body = _buckets(
            client, PATH_SERIES, since=since.isoformat(), until=until.isoformat(), bucket_seconds=3600
        )
    assert body["paths"] == []
    assert body["bucket_count"] == 6
    assert newest is not None and datetime.fromisoformat(body["latest_event_at"]) == newest


def test_path_series_does_not_touch_the_vault(
    audit_db: dict[str, Any], real_redis_urls: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    redis_backend = RealBackend(real_redis_urls)
    window = {"since": (NOW - timedelta(days=7)).isoformat(), "until": NOW.isoformat()}
    with _app_client(audit_db, real_redis_urls, monkeypatch) as base_url:
        client = AdminClient(base_url).signed_in()
        before = len(redis_backend.entries())
        assert _buckets(client, PATH_SERIES, **window, bucket_seconds=21600)["paths"]
        after_series = len(redis_backend.entries())
        # Control: an inventory read is a vault read, and this measurement sees it.
        assert client.get(f"{API_PREFIX}/inventory").status_code == 200
        after_inventory = len(redis_backend.entries())
    assert after_series == before
    assert after_inventory > before


# --- statement timeout (kv#112) -----------------------------------------------------------


def test_every_reader_transaction_carries_the_statement_timeout(audit_db: dict[str, Any]) -> None:
    async def timeout_inside(reader: AuditReader) -> timedelta:
        async with reader.read_only_connection() as connection:
            row = await (
                await connection.execute(
                    "select current_setting('statement_timeout')::interval as timeout"
                )
            ).fetchone()
            return row["timeout"]

    assert asyncio.run(timeout_inside(AuditReader(audit_db["dsn"]))) == timedelta(
        milliseconds=DEFAULT_AUDIT_STATEMENT_TIMEOUT_MS
    )
    assert asyncio.run(
        timeout_inside(AuditReader(audit_db["dsn"], statement_timeout_ms=1234))
    ) == timedelta(milliseconds=1234)
    # Control: the role's own sessions have none, so the value above is the reader's doing.
    with psycopg.connect(audit_db["dsn"]) as connection:
        assert connection.execute("show statement_timeout").fetchone()[0] == "0"


def test_the_statement_timeout_ends_with_the_reader_transaction(audit_db: dict[str, Any]) -> None:
    # Transaction-local, so a pooled server connection (pgbouncer, shared with wmah-data's
    # sink) never carries it to another client. The transaction is ended by a commit, not
    # the reader's own rollback: a rollback undoes a session-wide set_config too, so only a
    # commit tells the two apart.
    async def timeout_after_commit(reader: AuditReader) -> str:
        async with reader.read_only_connection() as connection:
            await connection.commit()
            row = await (await connection.execute("show statement_timeout")).fetchone()
            return row["statement_timeout"]

    reader = AuditReader(audit_db["dsn"], statement_timeout_ms=1234)
    assert asyncio.run(timeout_after_commit(reader)) == "0"


def test_postgresql_holds_the_largest_statement_timeout_the_config_accepts(
    audit_db: dict[str, Any],
) -> None:
    async def open_reader(timeout_ms: int) -> None:
        async with AuditReader(audit_db["dsn"], statement_timeout_ms=timeout_ms).read_only_connection():
            pass

    asyncio.run(open_reader(PG_STATEMENT_TIMEOUT_MAX_MS))
    with pytest.raises(psycopg.errors.InvalidParameterValue):
        asyncio.run(open_reader(PG_STATEMENT_TIMEOUT_MAX_MS + 1))


LOCKED_TIMEOUT_MS = 200


def test_an_audit_query_past_its_time_limit_is_a_503_of_its_own(
    audit_db: dict[str, Any],
    backend: FakeBackend | RealBackend,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.WARNING)
    timed = []
    # The timeout reaches the app through the real env parser.
    with running_app(
        backend,
        monkeypatch,
        **{DATABASE_URL_ENV: audit_db["dsn"], AUDIT_STATEMENT_TIMEOUT_ENV: str(LOCKED_TIMEOUT_MS)},
    ) as client:
        client.signed_in()
        # Another session holds the table, so each statement that reads it waits on the lock
        # until statement_timeout cancels it. Opened inside the app's block: a failure here
        # releases the lock before the server is asked to stop.
        with psycopg.connect(audit_db["superuser_dsn"]) as locker:
            locker.execute("lock table vault_audit.audit_events in access exclusive mode")
            for path, params in (
                (f"{API_PREFIX}/audit", {}),
                (f"{API_PREFIX}/overview", {}),
                (PATH_SERIES, SERIES_WINDOW),
            ):
                started = time.monotonic()
                response = client.get(path, params=params)
                timed.append((path, response, time.monotonic() - started))
            locker.rollback()
    for path, response, elapsed in timed:
        assert response.status_code == 503, (path, response.text)
        assert response.json()["error"] == "audit_query_timeout", path
        assert elapsed < LOCKED_TIMEOUT_MS / 1000 + 2, (path, elapsed)
        assert audit_db["dsn"] not in response.text and APP_PASSWORD not in response.text
    # PostgreSQL is read first, so the overview stopped before its inventory read.
    assert backend.entries() == []
    refused = [
        record.vault_admin_code
        for record in caplog.records
        if record.getMessage() == "vault_admin_request_refused"
    ]
    assert refused == ["audit_query_timeout"] * len(timed) == ["audit_query_timeout"] * 3
