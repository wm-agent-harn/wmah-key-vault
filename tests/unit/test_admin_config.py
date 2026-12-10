"""The admin app's environment contract: what it requires, and how it refuses (kv#69).

Every refusal must name the variable and must not repeat the value: several of these hold
credentials, and a start-up error is printed to a journal that more people read.
"""

from __future__ import annotations

from pathlib import Path

import pytest

pytest.importorskip("psycopg")

from wm_runtime_vault.admin import auth  # noqa: E402
from wm_runtime_vault.admin.config import (  # noqa: E402
    AUDIT_STATEMENT_TIMEOUT_ENV,
    COOKIE_SECURE_ENV,
    DATABASE_URL_ENV,
    DEFAULT_AUDIT_STATEMENT_TIMEOUT_MS,
    DEFAULT_COOKIE_SECURE,
    DEFAULT_SESSION_TTL_SECONDS,
    DEV_KEY_ENV,
    KEY_PREFIX_ENV,
    MASTER_KEY_FILE_ENV,
    OPERATORS_ENV,
    PORT_ENV,
    RETIRED_LOGIN_MAX_FAILURES_GLOBAL_ENV,
    RETIRED_LOGIN_MAX_FAILURES_PER_ACCOUNT_ENV,
    RETIRED_LOGIN_WINDOW_SECONDS_ENV,
    SESSION_KEY_ENV,
    SESSION_TTL_ENV,
    UI_DIST_ENV,
    AdminConfigError,
    load_config,
)
from wm_runtime_vault.redis_client import REDIS_URL_ENV  # noqa: E402

CANARY = "CANARY-config-value"
SESSION_KEY = f"{CANARY}-0123456789abcdef-session"
OPERATOR_LINE = auth.format_operator("alice", "config test password")
REQUIRED = {
    PORT_ENV: "8443",
    KEY_PREFIX_ENV: "wmah",
    OPERATORS_ENV: OPERATOR_LINE,
    SESSION_KEY_ENV: SESSION_KEY,
    DATABASE_URL_ENV: f"postgresql://wm_user:{CANARY}@db.example:5432/wm_db",
    REDIS_URL_ENV: f"redis://etluser:{CANARY}@redis-a:6379/13  redis://etluser:{CANARY}@redis-b:6379/13",
}
OPTIONAL = (
    SESSION_TTL_ENV,
    AUDIT_STATEMENT_TIMEOUT_ENV,
    MASTER_KEY_FILE_ENV,
    DEV_KEY_ENV,
    UI_DIST_ENV,
    COOKIE_SECURE_ENV,
    RETIRED_LOGIN_MAX_FAILURES_GLOBAL_ENV,
    RETIRED_LOGIN_MAX_FAILURES_PER_ACCOUNT_ENV,
    RETIRED_LOGIN_WINDOW_SECONDS_ENV,
)


@pytest.fixture
def env(monkeypatch: pytest.MonkeyPatch):  # type: ignore[no-untyped-def]
    for name in (*REQUIRED, *OPTIONAL):
        monkeypatch.delenv(name, raising=False)
    for name, value in REQUIRED.items():
        monkeypatch.setenv(name, value)
    return monkeypatch


def _refusal(name: str) -> str:
    with pytest.raises(AdminConfigError) as excinfo:
        load_config()
    message = str(excinfo.value)
    assert name in message, message
    assert CANARY not in message, message
    # No chained original either: a parser's own error can quote the text it choked on.
    refusal = excinfo.value
    assert refusal.__cause__ is None
    assert refusal.__context__ is None or refusal.__suppress_context__
    return message


def test_a_complete_environment_loads_with_the_documented_defaults(env) -> None:  # type: ignore[no-untyped-def]
    config = load_config()
    assert config.port == 8443 and config.key_prefix == "wmah"
    assert config.redis_urls == (
        f"redis://etluser:{CANARY}@redis-a:6379/13",
        f"redis://etluser:{CANARY}@redis-b:6379/13",
    )
    assert [operator.user for operator in config.operators] == ["alice"]
    assert config.session_ttl_seconds == DEFAULT_SESSION_TTL_SECONDS < 12 * 60 * 60
    assert config.audit_statement_timeout_ms == DEFAULT_AUDIT_STATEMENT_TIMEOUT_MS
    assert config.master_key_source == "disabled" and config.ui_dist is None
    assert config.cookie_secure is DEFAULT_COOKIE_SECURE
    # The config's repr carries no credential: session key, DSN, Redis URLs, hashes.
    assert CANARY not in repr(config)
    assert OPERATOR_LINE.rsplit("$", 1)[1] not in repr(config)


@pytest.mark.parametrize("name", list(REQUIRED))
def test_each_required_variable_missing_or_blank_refuses_to_start(env, name: str) -> None:  # type: ignore[no-untyped-def]
    env.delenv(name)
    _refusal(name)
    env.setenv(name, "   ")
    _refusal(name)


@pytest.mark.parametrize(
    ("name", "value"),
    [
        (PORT_ENV, f"{CANARY}"),
        (PORT_ENV, "0"),
        (PORT_ENV, "65536"),
        (KEY_PREFIX_ENV, f" {CANARY}"),
        (REDIS_URL_ENV, f"http://user:{CANARY}@redis:6379/0"),
        (REDIS_URL_ENV, f"redis://ok:6379/0 {CANARY}"),
        # Comma-joined, as the sink's candidates are written: with and without a db.
        (REDIS_URL_ENV, f"redis://etluser:{CANARY}@redis-a:6379/13,redis://etluser:{CANARY}@redis-b:6379/13"),
        (REDIS_URL_ENV, f"redis://etluser:{CANARY}@redis-a:6379,redis://etluser:{CANARY}@redis-b:6379"),
        (OPERATORS_ENV, f"alice:{CANARY}"),
        (OPERATORS_ENV, f"{CANARY}|x:scrypt$16384$8$1$AAAA$BBBB"),
        # Full-length salt and hash, and N above the floor but no power of two, so it is the
        # parameter probe that refuses.
        (OPERATORS_ENV, f"alice:scrypt$16385$8$1${auth.b64url_encode(bytes(16))}${auth.b64url_encode(bytes(32))}"),
        # Below the issued scrypt parameters (kv#85).
        (OPERATORS_ENV, f"{CANARY}:scrypt$1024$8$1${auth.b64url_encode(bytes(16))}${auth.b64url_encode(bytes(32))}"),
        # CANARY is valid base64url: 14 bytes, short of the 32-byte hash / 16-byte salt.
        (OPERATORS_ENV, f"alice:scrypt$16384$8$1${auth.b64url_encode(bytes(16))}${CANARY}"),
        (OPERATORS_ENV, f"alice:scrypt$16384$8$1${CANARY}${auth.b64url_encode(bytes(32))}"),
        # Mixed scrypt parameters (kv#80 1R): an unknown name is timed with entry #1's.
        (OPERATORS_ENV, f"{OPERATOR_LINE};{CANARY}:scrypt$32768$8$1${auth.b64url_encode(bytes(16))}${auth.b64url_encode(bytes(32))}"),
        (SESSION_KEY_ENV, f"{CANARY[:20]}"),
        (DATABASE_URL_ENV, f"host=db password={CANARY} 'unterminated"),
        (SESSION_TTL_ENV, "0"),
        (SESSION_TTL_ENV, CANARY),
        (AUDIT_STATEMENT_TIMEOUT_ENV, "0"),
        (AUDIT_STATEMENT_TIMEOUT_ENV, "1.5"),
        (AUDIT_STATEMENT_TIMEOUT_ENV, CANARY),
        (DEV_KEY_ENV, "true"),
        (COOKIE_SECURE_ENV, "true"),
        (COOKIE_SECURE_ENV, CANARY),
        (UI_DIST_ENV, f"/nonexistent/{CANARY}"),
    ],
)
def test_an_unusable_value_refuses_to_start_without_repeating_it(env, name: str, value: str) -> None:  # type: ignore[no-untyped-def]
    env.setenv(name, value)
    _refusal(name)


def test_a_statement_timeout_postgresql_cannot_hold_refuses_to_start(env) -> None:  # type: ignore[no-untyped-def]
    # statement_timeout's ceiling is INT_MAX ms; above it every audit request would fail.
    env.setenv(AUDIT_STATEMENT_TIMEOUT_ENV, "2147483648")
    assert "2147483648" not in _refusal(AUDIT_STATEMENT_TIMEOUT_ENV)
    env.setenv(AUDIT_STATEMENT_TIMEOUT_ENV, "2147483647")
    assert load_config().audit_statement_timeout_ms == 2147483647


@pytest.mark.parametrize(
    "value",
    [
        f"redis://etluser:pa,ss-{CANARY}@redis-a:6379/13",
        "unix:///run/redis/redis.sock?db=13",
        f"redis://etluser:{CANARY}@redis-a:6379",
    ],
)
def test_a_comma_in_the_password_a_unix_socket_or_no_db_still_starts(env, value: str) -> None:  # type: ignore[no-untyped-def]
    env.setenv(REDIS_URL_ENV, value)
    assert load_config().redis_urls == (value,)


def test_the_master_key_opt_in_is_explicit(env, tmp_path: Path) -> None:  # type: ignore[no-untyped-def]
    assert load_config().master_key_source == "disabled"
    env.setenv(DEV_KEY_ENV, "0")
    assert load_config().master_key_source == "disabled"
    env.setenv(DEV_KEY_ENV, "1")
    assert load_config().master_key_source == "dev"
    env.setenv(MASTER_KEY_FILE_ENV, "/run/credentials/wmah-vault-admin.service/master.key")
    config = load_config()
    assert config.master_key_source == "file" and config.dev_key is True
    env.delenv(DEV_KEY_ENV)
    env.setenv(MASTER_KEY_FILE_ENV, "  ")  # set-but-blank is unset
    assert load_config().master_key_source == "disabled"


def test_the_cookie_secure_setting_is_explicit_and_blank_is_the_default(env) -> None:  # type: ignore[no-untyped-def]
    for value, expected in (("1", True), ("0", False), (" 1 ", True), ("  ", DEFAULT_COOKIE_SECURE)):
        env.setenv(COOKIE_SECURE_ENV, value)
        assert load_config().cookie_secure is expected, value


def test_optional_values_are_read_when_set(env, tmp_path: Path) -> None:  # type: ignore[no-untyped-def]
    env.setenv(SESSION_TTL_ENV, "900")
    env.setenv(AUDIT_STATEMENT_TIMEOUT_ENV, "200")
    env.setenv(UI_DIST_ENV, str(tmp_path))
    config = load_config()
    assert config.session_ttl_seconds == 900 and config.ui_dist == tmp_path
    assert config.audit_statement_timeout_ms == 200


@pytest.mark.parametrize(
    "name",
    [
        RETIRED_LOGIN_MAX_FAILURES_GLOBAL_ENV,  # kv#80
        RETIRED_LOGIN_MAX_FAILURES_PER_ACCOUNT_ENV,  # kv#86
        RETIRED_LOGIN_WINDOW_SECONDS_ENV,  # kv#86
    ],
)
@pytest.mark.parametrize("value", ["20", "0", CANARY])
def test_a_removed_sign_in_limit_refuses_to_start_while_it_is_set(env, name: str, value: str) -> None:  # type: ignore[no-untyped-def]
    # kv#86 removed the lock. A deployment still setting one of the old variables believes
    # in a limit that no longer exists; it is told so at start, not ignored.
    env.setenv(name, value)
    assert _refusal(name) == (
        f"{name} was removed: failed sign-ins are no longer limited; unset it"
    )
    env.setenv(name, "  ")  # set-but-blank is unset
    load_config()
