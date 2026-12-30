"""Read-only queries over the PostgreSQL audit projection (wmah-data `vault_audit`).

The DSN is the shared wm_user one. psycopg opens every transaction as `BEGIN READ ONLY`
(read_only=True with autocommit off): pgbouncer does not forward startup `options`, so a
default_transaction_read_only carried in the DSN would never reach the server. wm_user
owns the vault_audit schema, so this is bug prevention, not a defence against a
compromised app — such an app could open a read-write transaction itself.

Columns are read from vault_audit.audit_events as defined by wmah-data V007, V013
(can_decrypt), V034 and V042 (reason). SELECT only.
"""

from __future__ import annotations

import binascii
import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass, replace
from datetime import datetime
from typing import Any

import psycopg
from psycopg.rows import dict_row

from wm_runtime_vault.admin.auth import b64url_decode, b64url_encode
from wm_runtime_vault.admin.config import (
    ADMIN_LOOKUP_OPERATIONS,
    ADMIN_PROVENANCE,
    ADMIN_SERVICE_SEGMENT,
    DEFAULT_AUDIT_STATEMENT_TIMEOUT_MS,
    OVERVIEW_WINDOW_HOURS,
    OWN_SECRET_RECENT_LIMIT,
    PG_CONNECT_TIMEOUT_SECONDS,
    PROVENANCE_TOP_LIMIT,
    RECENT_EVENTS_LIMIT,
)
from wm_runtime_vault.bootstrap import RUNNER_PROVENANCE_TO_PRINCIPAL_ENV

_AUDIT_COLUMNS = (
    "stream_entry_id",
    "event_type",
    "occurred_at",
    "secret_path",
    "version",
    "key_id",
    "active_version",
    "prior_active_version",
    "provenance",
    "principal",
    "operation",
    "prefix",
    "path_count",
    "is_active_read",
    "deleted_version_count",
    "actor",
    "outcome",
    "is_lifecycle",
    "can_decrypt",
    "reason",
)

# env and service come from the path an event names, or from the prefix a list asked
# for. An unscoped list has neither and matches no env/service filter.
_SCOPE = "coalesce(secret_path, prefix)"

# A runner's routine read: a value read granted to wm-secret-run under one of its
# provenances (kv#135). Only these can be set aside, and only on request — a refused runner
# read, a CLI read (provenance NULL) and an event without an operation all stay. The hide
# clause is `is not true` because a NULL provenance or operation makes this NULL, and
# `not (...)` would drop such a row; the count of what was hidden is `is true`, the exact
# complement, so hidden plus listed is everything the other conditions match.
_RUNNER_READ = (
    "(event_type = 'read_access' and operation = 'read'"
    " and provenance = any(%(runner_provenances)s))"
)
_RUNNER_PROVENANCES = list(RUNNER_PROVENANCE_TO_PRINCIPAL_ENV)
_HIDDEN_RUNNER_READS_SQL = (
    "select count(*)::int as hidden from vault_audit.audit_events where {where}"
)


@dataclass(frozen=True)
class AuditCursor:
    """Keyset position: the (occurred_at, stream_entry_id) of the last row served.

    stream_entry_id breaks ties between events with the same occurred_at, so a page
    boundary falling inside a tie neither repeats nor skips a row.
    """

    occurred_at: datetime
    entry_id: str

    def encode(self) -> str:
        payload = {"t": self.occurred_at.isoformat(), "id": self.entry_id}
        return b64url_encode(json.dumps(payload, separators=(",", ":")).encode("utf-8"))

    @classmethod
    def decode(cls, text: str) -> AuditCursor:
        try:
            payload = json.loads(b64url_decode(text).decode("utf-8"))
            occurred_at = datetime.fromisoformat(payload["t"])
            entry_id = payload["id"]
        except (binascii.Error, ValueError, KeyError, TypeError):
            raise ValueError("audit cursor is not readable") from None
        if occurred_at.tzinfo is None or not isinstance(entry_id, str) or not entry_id:
            raise ValueError("audit cursor is not readable")
        # The id is bound into the keyset query; PostgreSQL text cannot hold U+0000, so a
        # forged cursor carrying one would surface as a driver error (a 500), not a 400.
        if "\x00" in entry_id:
            raise ValueError("audit cursor is not readable")
        return cls(occurred_at=occurred_at, entry_id=entry_id)


@dataclass(frozen=True)
class AuditFilters:
    limit: int
    env: str | None = None
    service: str | None = None
    path: str | None = None
    actor: str | None = None
    action: str | None = None
    operation: str | None = None
    result: str | None = None
    since: datetime | None = None
    until: datetime | None = None
    cursor: AuditCursor | None = None
    hide_runner_reads: bool = False


@dataclass(frozen=True)
class AuditBucketsQuery:
    """The audit search's filters over a half-open window `[since, until)`, counted per
    `bucket_seconds` from `since`."""

    since: datetime
    until: datetime
    bucket_seconds: int
    env: str | None = None
    service: str | None = None
    path: str | None = None
    actor: str | None = None
    action: str | None = None
    operation: str | None = None
    result: str | None = None
    hide_runner_reads: bool = False


def _condition_clauses(
    filters: AuditFilters | AuditBucketsQuery,
) -> tuple[list[str], dict[str, Any]]:
    """The conditions a search and its buckets both apply — built once, so a bar can never
    count rows the table would not list."""
    clauses: list[str] = []
    params: dict[str, Any] = {}
    for column_sql, name, value in (
        (f"split_part({_SCOPE}, '/', 1)", "env", filters.env),
        (f"split_part({_SCOPE}, '/', 2)", "service", filters.service),
        ("secret_path", "path", filters.path),
        ("actor", "actor", filters.actor),
        ("event_type", "action", filters.action),
        ("operation", "operation", filters.operation),
        ("outcome", "result", filters.result),
    ):
        if value is not None:
            clauses.append(f"{column_sql} = %({name})s")
            params[name] = value
    if filters.since is not None:
        clauses.append("occurred_at >= %(since)s")
        params["since"] = filters.since
    if filters.until is not None:
        clauses.append("occurred_at < %(until)s")
        params["until"] = filters.until
    if filters.hide_runner_reads:
        clauses.append(f"{_RUNNER_READ} is not true")
        params["runner_provenances"] = _RUNNER_PROVENANCES
    return clauses, params


class AuditReader:
    def __init__(
        self, dsn: str, *, statement_timeout_ms: int = DEFAULT_AUDIT_STATEMENT_TIMEOUT_MS
    ) -> None:
        self._dsn = dsn
        self._statement_timeout_ms = statement_timeout_ms

    @asynccontextmanager
    async def read_only_connection(self) -> AsyncIterator[psycopg.AsyncConnection[dict[str, Any]]]:
        """The one way this app talks to PostgreSQL: a fresh, read-only, non-autocommit
        connection, rolled back and closed when the block ends. Every statement in it is
        cancelled past statement_timeout_ms (psycopg.errors.QueryCanceled)."""
        connection = await psycopg.AsyncConnection.connect(
            self._dsn,
            autocommit=False,
            row_factory=dict_row,
            connect_timeout=PG_CONNECT_TIMEOUT_SECONDS,
        )
        try:
            await connection.set_read_only(True)
            # The transaction's first statement. Local to the transaction (is_local = true),
            # which pgbouncer's transaction pooling keeps on one server connection — unlike
            # a startup option, which it does not forward (module docstring).
            await connection.execute(_STATEMENT_TIMEOUT_SQL, (str(self._statement_timeout_ms),))
            yield connection
            await connection.rollback()
        finally:
            await connection.close()

    async def search(self, filters: AuditFilters) -> dict[str, Any]:
        clauses, params = _condition_clauses(filters)
        params["limit"] = filters.limit + 1
        if filters.cursor is not None:
            clauses.append("(occurred_at, stream_entry_id) < (%(cursor_at)s, %(cursor_id)s)")
            params["cursor_at"] = filters.cursor.occurred_at
            params["cursor_id"] = filters.cursor.entry_id
        where = f"where {' and '.join(clauses)}" if clauses else ""
        query = (
            f"select {', '.join(_AUDIT_COLUMNS)} from vault_audit.audit_events {where} "
            "order by occurred_at desc, stream_entry_id desc limit %(limit)s"
        )
        async with self.read_only_connection() as connection:
            rows = await (await connection.execute(query, params)).fetchall()
        page = rows[: filters.limit]
        next_cursor = None
        if len(rows) > filters.limit:
            last = page[-1]
            next_cursor = AuditCursor(last["occurred_at"], last["stream_entry_id"]).encode()
        return {"items": [_audit_item(row) for row in page], "next_cursor": next_cursor}

    async def buckets(self, query: AuditBucketsQuery) -> dict[str, Any]:
        clauses, params = _condition_clauses(query)
        params["bucket_seconds"] = query.bucket_seconds
        params["admin_provenance"] = ADMIN_PROVENANCE
        statement = _AUDIT_BUCKETS_SQL.format(where=" and ".join(clauses))
        hidden = None
        async with self.read_only_connection() as connection:
            rows = await (await connection.execute(statement, params)).fetchall()
            latest = await (await connection.execute(_LATEST_EVENT_SQL)).fetchone()
            if query.hide_runner_reads:
                # Over the whole window, under the same conditions but the one that hides;
                # params already carry every value these clauses bind.
                shown, _ = _condition_clauses(replace(query, hide_runner_reads=False))
                where = " and ".join([*shown, f"{_RUNNER_READ} is true"])
                statement = _HIDDEN_RUNNER_READS_SQL.format(where=where)
                counted = await (await connection.execute(statement, params)).fetchone()
                hidden = counted["hidden"]
        body = {
            "since": query.since,
            "until": query.until,
            "bucket_seconds": query.bucket_seconds,
            "buckets": [dict(row) for row in rows],
            "latest_event_at": latest["latest_event_at"] if latest else None,
        }
        # Only when asked: the default answer stays the one the overview and the UI read.
        if hidden is not None:
            body["hidden_runner_reads"] = hidden
        return body

    async def path_series(
        self, *, since: datetime, until: datetime, bucket_seconds: int
    ) -> dict[str, Any]:
        """Every path's reads and changes per bucket of `[since, until)`, from one statement."""
        params = {"since": since, "until": until, "bucket_seconds": bucket_seconds}
        async with self.read_only_connection() as connection:
            row = await (await connection.execute(_AUDIT_PATH_SERIES_SQL, params)).fetchone()
        # An aggregate with no GROUP BY: one row, an empty window included.
        series = dict(row or {})
        return {
            "since": since,
            "until": until,
            "bucket_seconds": bucket_seconds,
            "bucket_count": series["bucket_count"],
            "latest_event_at": series["latest_event_at"],
            "paths": series["paths"],
        }

    async def overview(self) -> dict[str, Any]:
        params = {
            "window_hours": OVERVIEW_WINDOW_HOURS,
            "admin_provenance": ADMIN_PROVENANCE,
            "own_service": ADMIN_SERVICE_SEGMENT,
            "own_limit": OWN_SECRET_RECENT_LIMIT,
            "top_limit": PROVENANCE_TOP_LIMIT,
            "lookup_operations": list(ADMIN_LOOKUP_OPERATIONS),
            "recent_limit": RECENT_EVENTS_LIMIT,
        }
        async with self.read_only_connection() as connection:
            counts = await (await connection.execute(_OVERVIEW_COUNTS_SQL, params)).fetchone()
            provenance = await (await connection.execute(_PROVENANCE_TOP_SQL, params)).fetchall()
            listed = await (await connection.execute(_EVENT_LISTS_SQL, params)).fetchall()
        own_writes = [row for row in listed if row["list"] == "own"]
        figures = dict(counts or {})
        counted_at = figures.pop("counted_at")
        window_since = figures.pop("window_since")
        return {
            "counts": figures,
            # The window every *_24h figure counts: [since, until), until = counted_at.
            "counted_at": counted_at,
            "window": {"since": window_since, "until": counted_at},
            "read_access_by_provenance": [dict(row) for row in provenance],
            "own_secret_writes": {
                "total": own_writes[0]["total"] if own_writes else 0,
                "recent": [_columns(row, _OWN_WRITE_COLUMNS) for row in own_writes],
            },
            "recent_events": [
                _columns(row, _RECENT_EVENT_COLUMNS) for row in listed if row["list"] == "recent"
            ],
        }


# What each of _EVENT_LISTS_SQL's lists serves.
_OWN_WRITE_COLUMNS = (
    "occurred_at", "event_type", "secret_path", "version", "actor", "provenance",
)
_RECENT_EVENT_COLUMNS = (
    "stream_entry_id",
    "occurred_at",
    "event_type",
    "operation",
    "secret_path",
    "prefix",
    "actor",
    "provenance",
)


def _columns(row: dict[str, Any], names: tuple[str, ...]) -> dict[str, Any]:
    return {name: row[name] for name in names}


def _audit_item(row: dict[str, Any]) -> dict[str, Any]:
    item = dict(row)
    path = item.get("secret_path")
    item["own_secret"] = bool(path) and path.split("/")[1:2] == [ADMIN_SERVICE_SEGMENT]
    return item


# PostgreSQL takes a unitless statement_timeout in milliseconds; is_local = true ends it with
# the transaction.
_STATEMENT_TIMEOUT_SQL = "select set_config('statement_timeout', %s, true)"

# Ported from wmah-ops-console's vault read-model (vite.config.ts vaultReadModel, the KPI
# query), with two deliberate changes. First, the keyless count leaves out this app's own
# events. The app lists the inventory without the master key, so every page view would
# otherwise raise the very signal that is meant to catch keyless CLI access. The exclusion is
# `IS DISTINCT FROM`, never `<>`: CLI events carry provenance NULL, and `NULL <> 'admin_ui'`
# is NULL — `<>` would drop exactly the rows the figure exists to count, permanently.
# The excluded events are counted on their own line, so the split is visible.
# Second, the window is closed (kv#112): clock fixes counted_at, PostgreSQL's now() cut to
# the second, once, and every *_24h figure counts [window_since, counted_at) — the bounds
# the audit search takes as since (inclusive) and until (exclusive), so a search over them
# lists exactly the rows a figure counted. ops-console counts from now() - 24 hours with no
# upper bound. The filters read the bounds from clock, joined to every row; the select list
# reads them through subqueries, so the aggregate, with no GROUP BY, still returns its one
# row, bounds included, on an empty table.
# Each signal is counted twice, over the window and over every row kept (access rows are
# pruned by wmah-data's sink, lifecycle rows are not), so the overview's ledger can show both
# columns from this one statement.
_OVERVIEW_COUNTS_SQL = """
with clock as (
    select counted_at, counted_at - make_interval(hours => %(window_hours)s) as window_since
    from (select date_trunc('second', now()) as counted_at) as truncated
)
select (select counted_at from clock) as counted_at,
       (select window_since from clock) as window_since,
       count(*)::int as total,
       count(*) filter (where is_lifecycle)::int as lifecycle,
       count(*) filter (where not is_lifecycle)::int as access,
       count(*) filter (where event_type = 'read_access')::int as read_access,
       count(*) filter (where can_decrypt is true)::int as keyed,
       count(*) filter (where can_decrypt is false
                        and provenance is distinct from %(admin_provenance)s)::int as keyless,
       count(*) filter (where can_decrypt is false
                        and provenance is not distinct from %(admin_provenance)s)::int
         as keyless_admin_ui,
       count(*) filter (where can_decrypt is null)::int as unobserved,
       count(*) filter (where event_type = 'read_access'
                        and occurred_at >= clock.window_since
                        and occurred_at < clock.counted_at)::int as read_access_24h,
       count(*) filter (where occurred_at >= clock.window_since
                        and occurred_at < clock.counted_at
                        and can_decrypt is true)::int as keyed_24h,
       count(*) filter (where occurred_at >= clock.window_since
                        and occurred_at < clock.counted_at
                        and can_decrypt is false
                        and provenance is distinct from %(admin_provenance)s)::int as keyless_24h,
       count(*) filter (where occurred_at >= clock.window_since
                        and occurred_at < clock.counted_at
                        and can_decrypt is false
                        and provenance is not distinct from %(admin_provenance)s)::int
         as keyless_admin_ui_24h,
       count(*) filter (where occurred_at >= clock.window_since
                        and occurred_at < clock.counted_at
                        and can_decrypt is null)::int as unobserved_24h,
       count(*) filter (where event_type = 'permission_denied')::int as denied,
       count(*) filter (where event_type = 'permission_denied'
                        and occurred_at >= clock.window_since
                        and occurred_at < clock.counted_at)::int as denied_24h,
       count(*) filter (where event_type = 'decrypt_failure')::int as decrypt_failures,
       count(*) filter (where event_type = 'decrypt_failure'
                        and occurred_at >= clock.window_since
                        and occurred_at < clock.counted_at)::int as decrypt_failures_24h
from vault_audit.audit_events cross join clock
"""

# The search's rows counted per bucket of [since, until): starts at since + k·stride, every
# one present (zero-filled), the last one cut at until. Both sides build the stride in SQL
# from seconds, so date_bin and generate_series agree on every start: an interval like
# '1 day' would be added in calendar days in the session TimeZone by generate_series (23 or
# 25 hours across a DST change) while date_bin steps exact seconds. "Keyless" is the
# overview's figure: this app's own reads are left out, NULL provenance stays in. "Reads" and
# "changes" are the path series' (below), over every path: value reads and lifecycle events,
# where read_access counts this app's lookups and reveals too. Unlike the path series they
# do not require a secret_path: the store records no value read or lifecycle event without
# one, so both count the same rows (a test holds the two routes to the same counts).
_AUDIT_BUCKETS_SQL = """
with binned as (
    select date_bin(make_interval(secs => %(bucket_seconds)s), occurred_at,
                    %(since)s::timestamptz) as start,
           count(*)::int as events,
           count(*) filter (where event_type = 'permission_denied')::int as denied,
           count(*) filter (where event_type = 'decrypt_failure')::int as decrypt_failures,
           count(*) filter (where event_type = 'read_access')::int as read_access,
           count(*) filter (where can_decrypt is false
                            and provenance is distinct from %(admin_provenance)s)::int
             as keyless,
           count(*) filter (where event_type = 'read_access' and operation = 'read')::int
             as reads,
           count(*) filter (where is_lifecycle)::int as changes
    from vault_audit.audit_events
    where {where}
    group by 1
)
select s.start,
       coalesce(binned.events, 0) as events,
       coalesce(binned.denied, 0) as denied,
       coalesce(binned.decrypt_failures, 0) as decrypt_failures,
       coalesce(binned.read_access, 0) as read_access,
       coalesce(binned.keyless, 0) as keyless,
       coalesce(binned.reads, 0) as reads,
       coalesce(binned.changes, 0) as changes
from generate_series(%(since)s::timestamptz, %(until)s::timestamptz,
                     make_interval(secs => %(bucket_seconds)s)) as s(start)
left join binned using (start)
where s.start < %(until)s
order by s.start
"""

# The newest event replicated at all, whatever the filters: a sink that stopped looks
# exactly like a quiet period, and this is the time to read the bars against.
_LATEST_EVENT_SQL = "select max(occurred_at) as latest_event_at from vault_audit.audit_events"

# The inventory's activity per path over [since, until), bucketed like _AUDIT_BUCKETS_SQL
# (the stride built from seconds on both sides, for the same DST reason). Reads are value
# reads, read_access with operation 'read' (a runner's bootstrap, the CLI's get); inspect,
# list and reveal — every read this app makes among them — are left out, and so are
# refusals and decrypt failures. Changes are the lifecycle events. A path with neither in
# the window is absent; every path present carries one zero-filled count per bucket (grid
# x distinct paths). One statement, so the
# counts and latest_event_at (as in _LATEST_EVENT_SQL) come from one snapshot; with no
# GROUP BY on the outer aggregate it returns its one row on an empty window too.
_AUDIT_PATH_SERIES_SQL = """
with grid as (
    select s.start
    from generate_series(%(since)s::timestamptz, %(until)s::timestamptz,
                         make_interval(secs => %(bucket_seconds)s)) as s(start)
    where s.start < %(until)s
),
binned as (
    select secret_path,
           date_bin(make_interval(secs => %(bucket_seconds)s), occurred_at,
                    %(since)s::timestamptz) as start,
           count(*) filter (where event_type = 'read_access' and operation = 'read')::int
             as reads,
           count(*) filter (where is_lifecycle)::int as changes
    from vault_audit.audit_events
    where occurred_at >= %(since)s and occurred_at < %(until)s
      and secret_path is not null
      and ((event_type = 'read_access' and operation = 'read') or is_lifecycle)
    group by 1, 2
),
series as (
    select paths.secret_path,
           array_agg(coalesce(binned.reads, 0) order by grid.start) as reads,
           array_agg(coalesce(binned.changes, 0) order by grid.start) as changes
    from (select distinct secret_path from binned) as paths
    cross join grid
    left join binned on binned.secret_path = paths.secret_path and binned.start = grid.start
    group by paths.secret_path
)
select (select count(*) from grid)::int as bucket_count,
       (select max(occurred_at) from vault_audit.audit_events) as latest_event_at,
       coalesce(json_agg(json_build_object('secret_path', secret_path, 'reads', reads,
                                           'changes', changes) order by secret_path),
                '[]'::json) as paths
from series
"""

_PROVENANCE_TOP_SQL = """
select provenance, count(*)::int as events
from vault_audit.audit_events
where event_type = 'read_access'
group by provenance
order by events desc, provenance nulls last
limit %(top_limit)s
"""

# Two lists of rows from one statement: a fourth one would take the overview's worst case
# past the ingress's 60 s (config.py, the statement time limit).
# own: lifecycle events on the app's own secrets. These change who can sign in (or how the
# app reaches Redis/PG) at the next restart, so they are surfaced on their own.
# recent: the newest events, without the lookups this app makes to draw its screens. Opening
# the overview records one list, and one inspect per path, which alone would fill the list.
# Only those go: this app's reveals, writes and refusals stay, and so does every lookup by
# someone else. `is not true`, because a NULL operation or provenance makes the condition
# NULL, and `not (...)` would drop such a row.
_EVENT_LISTS_SQL = """
with own as (
    select 'own' as list, count(*) over ()::int as total, *
    from vault_audit.audit_events
    where is_lifecycle and split_part(secret_path, '/', 2) = %(own_service)s
    order by occurred_at desc, stream_entry_id desc
    limit %(own_limit)s
),
recent as (
    select 'recent' as list, null::int as total, *
    from vault_audit.audit_events
    where (event_type = 'read_access' and provenance = %(admin_provenance)s
           and operation = any(%(lookup_operations)s)) is not true
    order by occurred_at desc, stream_entry_id desc
    limit %(recent_limit)s
)
select list, total, stream_entry_id, occurred_at, event_type, operation, secret_path, prefix,
       version, actor, provenance
from (select * from own union all select * from recent) as listed
order by list, occurred_at desc, stream_entry_id desc
"""
