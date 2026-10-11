from __future__ import annotations

import pytest
import redis.asyncio as redis

from wm_runtime_vault.redis_client import (
    REDIS_URL_ENV,
    RuntimeVaultRedisUrlError,
    redis_urls_from_env,
)

PASSWORD = "CANARY-redis-url-pw"
# The front of a password with an unencoded space: alone it reads as a valid port.
PASSWORD_FRONT = "48213"


def test_env_unset_reads_as_not_configured(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(REDIS_URL_ENV, raising=False)
    assert redis_urls_from_env() is None


def test_env_blank_reads_as_not_configured(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(REDIS_URL_ENV, "   ")
    assert redis_urls_from_env() is None


def test_env_single_url(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(REDIS_URL_ENV, "redis://:pw@host:6379/13")
    assert redis_urls_from_env() == ["redis://:pw@host:6379/13"]


def test_env_whitespace_separated_candidates(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(REDIS_URL_ENV, " redis://a:6379/0  redis://b:6379/0\n")
    assert redis_urls_from_env() == ["redis://a:6379/0", "redis://b:6379/0"]


def _redis_py_reads(url: str) -> dict[str, object]:
    # from_url only builds a pool; nothing connects.
    return redis.from_url(url).connection_pool.connection_kwargs


@pytest.mark.parametrize(
    ("value", "position"),
    [
        # The sink's comma-joined VAULT_SINK_REDIS_CANDIDATES copied as-is, both forms. With
        # a db the port parses and only the path ("/13,redis://...") gives it away.
        (f"redis://etl:{PASSWORD}@a:6379/13,redis://etl:{PASSWORD}@b:6379/13", 1),
        (f"redis://etl:{PASSWORD}@a:6379,redis://etl:{PASSWORD}@b:6379", 1),
        (f"rediss://etl:{PASSWORD}@a:6379/13,rediss://etl:{PASSWORD}@b:6379/13", 1),
        (f"redis://etl:{PASSWORD}@a:6379/13 redis://etl:{PASSWORD}@b:6379/13,redis://c/13", 2),
        (f"redis://etl:{PASSWORD}@a:6379/13;x", 1),
        # One scheme over a comma-joined host list: the path is fine, the port is not.
        (f"redis://etl:{PASSWORD}@a:6379,b:6379/13", 1),
        (f"redis://etl:{PASSWORD}@a:port/13", 1),
        (f"redis://etl:{PASSWORD}@a:65536/13", 1),
        (f"redis://etl:{PASSWORD}@[::1/13", 1),
        # A password with an unencoded space splits into `redis://etl:48213` — a valid URL,
        # host etl, port 48213 — and a scheme-less tail, which is what gets refused.
        (f"redis://etl:{PASSWORD_FRONT} {PASSWORD}@a:6379/13", 2),
        (f"redis://:{PASSWORD_FRONT} {PASSWORD}@a:6379/13", 2),
        (f"redis://etl:{PASSWORD}@b:6379/13\tredis://etl:{PASSWORD_FRONT}\t{PASSWORD}@a:6379/13", 3),
    ],
)
def test_a_malformed_candidate_is_refused_by_position_without_quoting_it(
    monkeypatch: pytest.MonkeyPatch, value: str, position: int
) -> None:
    monkeypatch.setenv(REDIS_URL_ENV, value)
    with pytest.raises(RuntimeVaultRedisUrlError) as excinfo:
        redis_urls_from_env()
    message = str(excinfo.value)
    assert f"{REDIS_URL_ENV} candidate #{position} " in message, message
    assert PASSWORD not in message and "etl" not in message and "6379" not in message
    assert PASSWORD_FRONT not in message


def test_what_the_refused_comma_pair_means_to_redis_py() -> None:
    # Why the shape check exists: redis-py takes the db form as host a on DB 0, and the
    # no-db form only fails once a connection is built — a 500 per request in the admin app.
    assert _redis_py_reads(f"redis://etl:{PASSWORD}@a:6379/13,redis://etl:{PASSWORD}@b:6379/13")[
        "host"
    ] == "a"
    assert "db" not in _redis_py_reads(
        f"redis://etl:{PASSWORD}@a:6379/13,redis://etl:{PASSWORD}@b:6379/13"
    )
    with pytest.raises(ValueError):
        _redis_py_reads(f"redis://etl:{PASSWORD}@a:6379,redis://etl:{PASSWORD}@b:6379")


@pytest.mark.parametrize(
    ("value", "db"),
    [
        (f"redis://etl:{PASSWORD}@a:6379/13  redis://etl:{PASSWORD}@b:6379/13", 13),
        # The docstring allows a comma in userinfo, so commas are not banned as such.
        ("redis://etl:pa,ss@a:6379/13", 13),
        ("rediss://etl:pw@a:6380/13", 13),
        ("redis://[::1]:6379/13", 13),
        # No db at all is not this parser's call (the deployment checks require one).
        ("redis://etl:pw@a:6379", None),
        ("redis://etl:pw@a:6379/", None),
        ("redis://etl:pw@a:6379?db=13", 13),
        # unix:// is not checked: its path is the socket file, and ?db= is the db.
        ("unix:///run/redis/redis.sock?db=13", 13),
    ],
)
def test_a_well_formed_candidate_is_returned_as_given(
    monkeypatch: pytest.MonkeyPatch, value: str, db: int | None
) -> None:
    monkeypatch.setenv(REDIS_URL_ENV, value)
    urls = redis_urls_from_env()
    assert urls == value.split()
    for url in urls:
        assert _redis_py_reads(url).get("db") == db
