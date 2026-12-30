"""Every environment variable, default and limit of the vault admin app, in one place.

load_config() reads the process environment once at start-up and refuses to return a
config with any required value missing or unusable. A refusal names the variable and the
problem, never the value: several of these hold credentials (session key, operator
hashes, a DSN or Redis URL with a password in it).
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

import psycopg

from wm_runtime_vault.admin.auth import (
    Operator,
    OperatorFormatError,
    parse_operators,
    probe_operator,
)
from wm_runtime_vault.redis_client import (
    REDIS_URL_ENV,
    RuntimeVaultRedisUrlError,
    redis_urls_from_env,
)

# --- fixed by design, deliberately not configurable -------------------------------------

# Loopback only. Both ways in arrive on loopback — the ingress nginx that terminates TLS
# on the public port (kv#80) and `ssh -L` — so there is no setting that binds it to another
# address.
BIND_HOST = "127.0.0.1"

# DNS-rebinding defence: the Host header's HOSTNAME must be loopback. The port is
# intentionally not compared — see ALLOWED_HOSTNAMES' use in app.py.
ALLOWED_HOSTNAMES = frozenset({"localhost", "127.0.0.1", "[::1]"})

# Every route lives under one path, which is also the session cookie's Path. Cookies are
# not isolated by port (RFC 6265 §8.5), so other http://localhost apps on the operator's
# PC would receive a cookie scoped to "/"; a narrow Path keeps it to this app's URLs.
BASE_PATH = "/vault-admin"
API_PREFIX = f"{BASE_PATH}/api"
AUTH_PREFIX = f"{BASE_PATH}/auth"
LOGIN_PATH = f"{AUTH_PREFIX}/login"
SESSION_PATH = f"{AUTH_PREFIX}/session"
LOGOUT_PATH = f"{AUTH_PREFIX}/logout"
# The only Content-Type a sign-in is accepted with — not a CORS-safelisted type, so a
# cross-site page cannot send it without a preflight this app never answers.
LOGIN_MEDIA_TYPE = "application/json"

# Unprefixed and unique. NOT `__Host-`: Chrome rejects the prefix on http://localhost
# (httpwg/http-extensions#2605). `Secure` is COOKIE_SECURE_ENV's choice — see
# DEFAULT_COOKIE_SECURE.
SESSION_COOKIE_NAME = "wmah_vault_admin_session"
CSRF_HEADER_NAME = "x-csrf-token"

# The built UI's files (UI_DIST_ENV). Vite names each file under `assets/` by a hash of its
# content, so a name never changes its bytes and a browser may keep it without asking. Every
# other file keeps its name across releases — index.html, which names the hashed ones, above
# all — so a browser must ask each time; it gets a 304 while the file is unchanged.
UI_HASHED_DIR = "assets"
UI_HASHED_CACHE_CONTROL = "public, max-age=31536000, immutable"
UI_CACHE_CONTROL = "no-cache"

# Recorded on every audit event the app causes; the actor is the signed-in operator.
ADMIN_PROVENANCE = "admin_ui"
# The service segment of the app's own secrets (`<env>/wmah-vault-admin/<NAME>`). They
# reach the app as environment variables at start, so a write takes effect on restart.
ADMIN_SERVICE_SEGMENT = "wmah-vault-admin"

# --- environment variables ----------------------------------------------------------------

PORT_ENV = "WMAH_VAULT_ADMIN_PORT"
KEY_PREFIX_ENV = "WMAH_VAULT_ADMIN_REDIS_KEY_PREFIX"
OPERATORS_ENV = "WMAH_VAULT_ADMIN_OPERATORS"
SESSION_KEY_ENV = "WMAH_VAULT_ADMIN_SESSION_KEY"
SESSION_TTL_ENV = "WMAH_VAULT_ADMIN_SESSION_TTL_SECONDS"
DATABASE_URL_ENV = "WMAH_VAULT_ADMIN_DATABASE_URL"
AUDIT_STATEMENT_TIMEOUT_ENV = "WMAH_VAULT_ADMIN_AUDIT_STATEMENT_TIMEOUT_MS"
MASTER_KEY_FILE_ENV = "WMAH_VAULT_ADMIN_MASTER_KEY_FILE"
DEV_KEY_ENV = "WMAH_VAULT_ADMIN_DEV_KEY"
UI_DIST_ENV = "WMAH_VAULT_ADMIN_UI_DIST"
COOKIE_SECURE_ENV = "WMAH_VAULT_ADMIN_COOKIE_SECURE"
# Removed sign-in limits — the global cap in kv#80, the per-account limit and its window
# in kv#86, which took the lock out altogether. They are still read so that a deployment
# that sets one is refused at start, not left believing a limit protects it.
RETIRED_LOGIN_MAX_FAILURES_GLOBAL_ENV = "WMAH_VAULT_ADMIN_LOGIN_MAX_FAILURES_GLOBAL"
RETIRED_LOGIN_MAX_FAILURES_PER_ACCOUNT_ENV = "WMAH_VAULT_ADMIN_LOGIN_MAX_FAILURES_PER_ACCOUNT"
RETIRED_LOGIN_WINDOW_SECONDS_ENV = "WMAH_VAULT_ADMIN_LOGIN_WINDOW_SECONDS"
# Redis candidates reuse the CLIs' contract: REDIS_URL_ENV (WM_RUNTIME_VAULT_REDIS_URL),
# whitespace-separated.

# --- defaults and limits --------------------------------------------------------------------

# One hour — a quarter of ops-console's 12h. This session can reveal plaintext.
DEFAULT_SESSION_TTL_SECONDS = 60 * 60
MIN_SESSION_KEY_LENGTH = 32
# Matches the default libuv/OpenSSL worker budget ops-console sized its cap on.
MAX_INFLIGHT_VERIFY = 4
VERIFY_BUSY_RETRY_AFTER_SECONDS = 1
MIN_OPERATOR_PASSWORD_LENGTH = 12
# Off by default: over plain http://localhost and http://127.0.0.1 — the SSH tunnel —
# WebKit (Safari's engine) drops a Secure cookie, so a sign-in succeeds and the next
# request is unauthenticated (kv#80, measured with Playwright 1.63: WebKit 26.6 drops it,
# Chromium 153 and Firefox 155 keep it). The public-port deployment must turn it on:
# cookies are not isolated by port (RFC 6265 §8.5), and without Secure a plain-http
# request to the public host name would carry the session.
DEFAULT_COOKIE_SECURE = False

LOGIN_BODY_MAX_BYTES = 8 * 1024
SECRET_VALUE_MAX_BYTES = 64 * 1024
# JSON can spend six bytes on one escaped byte (\u00XX), so a body has to be able to carry
# a maximal value fully escaped plus the rest of the request.
REQUEST_BODY_MAX_BYTES = 6 * SECRET_VALUE_MAX_BYTES + LOGIN_BODY_MAX_BYTES

# Login names come from unauthenticated bodies; logs keep this many characters of one.
LOG_NAME_MAX_CHARS = 64

AUDIT_PAGE_DEFAULT_LIMIT = 50
AUDIT_PAGE_MAX_LIMIT = 200
OWN_SECRET_RECENT_LIMIT = 20
PROVENANCE_TOP_LIMIT = 4
RECENT_EVENTS_LIMIT = 6
# The lookups this app makes to draw its own screens (read_access operations).
ADMIN_LOOKUP_OPERATIONS = ("list", "inspect")
# The window behind every "(24h)" figure: [counted_at - 24h, counted_at), counted_at being
# PostgreSQL's now() cut to the second and served with the figures (/overview
# audit_counted_at, audit_window). ops-console's vault read-model counts from
# now() - interval '24 hours' with no upper bound (wmah-ops-console vite.config.ts); the two
# windows differ by under a second at each end, so its figure can be higher by rows stamped
# at or after the count's second, or lower by rows in the first second of this window.
OVERVIEW_WINDOW_HOURS = 24
# The audit histogram (GET {API_PREFIX}/audit/buckets): the narrowest bucket, and the most
# buckets one window may be cut into.
AUDIT_BUCKET_MIN_SECONDS = 60
AUDIT_BUCKETS_MAX = 200
PG_CONNECT_TIMEOUT_SECONDS = 5
# PostgreSQL's statement_timeout for each audit SQL statement (user decision 2026-12-08;
# not measured against the dev audit table). It bounds one statement, not one request: the
# worst case is statements x this + PG_CONNECT_TIMEOUT_SECONDS — /overview 3 x 15 s + 5 s
# ~ 50 s, /audit/buckets ~ 35 s (3 x 15 s + 5 s ~ 50 s with hide_runner_reads=1, which adds
# the count of what it hid), /audit ~ 20 s, /audit/path-series ~ 20 s — against the
# ingress nginx's default 60 s read timeout (wmah-infra sets none). Raise it only with that
# ingress timeout in mind.
DEFAULT_AUDIT_STATEMENT_TIMEOUT_MS = 15_000
# The most statement_timeout takes: an integer setting in milliseconds, capped at INT_MAX
# (pg_settings max_val; runtime-config-client in the PostgreSQL docs). A larger value would
# start the app and then fail every audit request, when set_config refuses it.
PG_STATEMENT_TIMEOUT_MAX_MS = 2_147_483_647

_REDIS_URL_SCHEMES = frozenset({"redis", "rediss", "unix"})


class AdminConfigError(ValueError):
    """A refusal to start. The message names a variable; it never contains its value."""


@dataclass(frozen=True)
class AdminConfig:
    port: int
    key_prefix: str
    redis_urls: tuple[str, ...] = field(repr=False)
    operators: tuple[Operator, ...] = field(repr=False)
    session_key: str = field(repr=False)
    session_ttl_seconds: int
    database_url: str = field(repr=False)
    audit_statement_timeout_ms: int
    master_key_file: str | None
    dev_key: bool
    ui_dist: Path | None
    cookie_secure: bool

    @property
    def master_key_source(self) -> str:
        """Which opt-in is set: "file", "dev", or "disabled" (keyless operation only)."""
        if self.master_key_file is not None:
            return "file"
        if self.dev_key:
            return "dev"
        return "disabled"


def load_config() -> AdminConfig:
    _refuse_retired(RETIRED_LOGIN_MAX_FAILURES_GLOBAL_ENV)
    _refuse_retired(RETIRED_LOGIN_MAX_FAILURES_PER_ACCOUNT_ENV)
    _refuse_retired(RETIRED_LOGIN_WINDOW_SECONDS_ENV)
    return AdminConfig(
        port=_port(),
        key_prefix=_key_prefix(),
        redis_urls=_redis_urls(),
        operators=_operators(),
        session_key=_session_key(),
        session_ttl_seconds=_positive_int(SESSION_TTL_ENV, DEFAULT_SESSION_TTL_SECONDS),
        database_url=_database_url(),
        audit_statement_timeout_ms=_audit_statement_timeout_ms(),
        master_key_file=_optional(MASTER_KEY_FILE_ENV),
        dev_key=_flag(DEV_KEY_ENV),
        ui_dist=_ui_dist(),
        cookie_secure=_flag(COOKIE_SECURE_ENV, default=DEFAULT_COOKIE_SECURE),
    )


def _optional(name: str) -> str | None:
    # Set-but-blank reads as unset, the same rule redis_urls_from_env applies.
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return None
    return raw


def _refuse_retired(name: str) -> None:
    # No issue number: the three went in different changes (kv#80, kv#86), and this one
    # sentence has to be true for each.
    if _optional(name) is not None:
        raise AdminConfigError(
            f"{name} was removed: failed sign-ins are no longer limited; unset it"
        )


def _required(name: str) -> str:
    raw = _optional(name)
    if raw is None:
        raise AdminConfigError(f"{name} is required")
    return raw


def _port() -> int:
    raw = _required(PORT_ENV).strip()
    if not raw.isascii() or not raw.isdigit() or not 1 <= int(raw) <= 65535:
        raise AdminConfigError(f"{PORT_ENV} must be a TCP port number (1-65535)")
    return int(raw)


def _key_prefix() -> str:
    raw = _required(KEY_PREFIX_ENV)
    # A different prefix is not an error to Redis — it is a different, empty namespace.
    # Surrounding whitespace is therefore refused rather than trimmed or used as typed.
    if raw != raw.strip():
        raise AdminConfigError(f"{KEY_PREFIX_ENV} must not have surrounding whitespace")
    return raw


def _redis_urls() -> tuple[str, ...]:
    try:
        urls = redis_urls_from_env()
    except RuntimeVaultRedisUrlError as exc:
        # Refused here, not on the first request: redis-py takes such a candidate as its
        # first host on DB 0, or fails per request with a 500 when the port is unreadable.
        raise AdminConfigError(str(exc)) from None
    if not urls:
        raise AdminConfigError(f"{REDIS_URL_ENV} is required")
    for position, url in enumerate(urls, start=1):
        try:
            scheme = urlsplit(url).scheme
        except ValueError:
            scheme = ""
        if scheme not in _REDIS_URL_SCHEMES:
            raise AdminConfigError(
                f"{REDIS_URL_ENV} candidate #{position} is not a redis://, rediss:// or "
                "unix:// URL"
            )
    return tuple(urls)


def _operators() -> tuple[Operator, ...]:
    raw = _required(OPERATORS_ENV)
    try:
        operators = parse_operators(raw)
    except OperatorFormatError as exc:
        raise AdminConfigError(f"{OPERATORS_ENV}: {exc}") from None
    if not operators:
        raise AdminConfigError(f"{OPERATORS_ENV} holds no operator entries")
    for position, operator in enumerate(operators, start=1):
        try:
            probe_operator(operator, position=position)
        except OperatorFormatError as exc:
            raise AdminConfigError(f"{OPERATORS_ENV}: {exc}") from None
    return operators


def _session_key() -> str:
    key = (_optional(SESSION_KEY_ENV) or "").strip()
    if len(key) < MIN_SESSION_KEY_LENGTH:
        raise AdminConfigError(
            f"{SESSION_KEY_ENV} is required and must be at least {MIN_SESSION_KEY_LENGTH} "
            "characters — a short key makes the session signature forgeable"
        )
    return key


def _database_url() -> str:
    raw = _required(DATABASE_URL_ENV)
    try:
        psycopg.conninfo.conninfo_to_dict(raw)
    except psycopg.ProgrammingError:
        # `from None`: libpq's parse error quotes the text around the fault, which can be
        # the password.
        raise AdminConfigError(f"{DATABASE_URL_ENV} is not a valid PostgreSQL DSN") from None
    return raw


def _flag(name: str, *, default: bool = False) -> bool:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    if raw.strip() == "0":
        return False
    if raw.strip() == "1":
        return True
    # A typo must not silently mean "off" (or "on").
    raise AdminConfigError(f"{name} must be '1', '0' or unset")


def _positive_int(name: str, default: int) -> int:
    raw = _optional(name)
    if raw is None:
        return default
    stripped = raw.strip()
    if not stripped.isascii() or not stripped.isdigit() or int(stripped) < 1:
        raise AdminConfigError(f"{name} must be a positive integer")
    return int(stripped)


def _audit_statement_timeout_ms() -> int:
    timeout_ms = _positive_int(
        AUDIT_STATEMENT_TIMEOUT_ENV, DEFAULT_AUDIT_STATEMENT_TIMEOUT_MS
    )
    if timeout_ms > PG_STATEMENT_TIMEOUT_MAX_MS:
        raise AdminConfigError(
            f"{AUDIT_STATEMENT_TIMEOUT_ENV} must be at most {PG_STATEMENT_TIMEOUT_MAX_MS}"
            " (PostgreSQL's statement_timeout limit)"
        )
    return timeout_ms


def _ui_dist() -> Path | None:
    raw = _optional(UI_DIST_ENV)
    if raw is None:
        return None
    path = Path(raw).expanduser()
    if not path.is_dir():
        raise AdminConfigError(f"{UI_DIST_ENV} is set but is not a directory")
    return path
