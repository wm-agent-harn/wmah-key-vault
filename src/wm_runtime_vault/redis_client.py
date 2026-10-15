from __future__ import annotations

import asyncio
import logging
import math
import os
import re
from inspect import isawaitable
from typing import Any, Callable
from urllib.parse import urlsplit, urlunsplit

import redis.asyncio as redis

from wm_runtime_vault.models import RuntimeVaultError

RedisClientFactory = Callable[[str], Any]

_LOGGER = logging.getLogger("wm_runtime_vault.audit")

_ROLE_MASTER = "master"
_ROLE_REPLICAS = frozenset({"replica", "slave"})


# Short probe budget for the ROLE/INFO handshake against each candidate. The
# bootstrap runner is a one-shot: a candidate that does not answer quickly is
# treated as unreachable rather than blocking the whole start-up. Overridable
# for ops tuning of the real 2-node deployment via the env var below, clamped to
# a finite ceiling so a stray override can never turn the probe into an
# unbounded wait on a blackholed candidate.
DEFAULT_REDIS_PROBE_TIMEOUT_SECONDS = 2.0
MAX_REDIS_PROBE_TIMEOUT_SECONDS = 60.0
REDIS_PROBE_TIMEOUT_ENV = "WM_RUNTIME_VAULT_REDIS_PROBE_TIMEOUT_SECONDS"
REDIS_URL_ENV = "WM_RUNTIME_VAULT_REDIS_URL"

# The path of a redis:// or rediss:// candidate is its DB number and nothing else: '',
# '/' or '/<digits>'. redis-py reads any other path as "no db" and connects to DB 0
# without a word — which is what a comma-joined pair becomes, since
# "redis://a:6379/13,redis://b:6379/13" parses as host a with the path
# "/13,redis://b:6379/13". A unix:// path is the socket file, so it is not checked.
_REDIS_DB_PATH_RE = re.compile(r"(/[0-9]*)?")
_TCP_REDIS_SCHEMES = frozenset({"redis", "rediss"})


class RuntimeVaultRedisMasterError(RuntimeVaultError):
    """Raised when a Redis master cannot be unambiguously selected among candidates."""


class RuntimeVaultRedisNoMasterError(RuntimeVaultRedisMasterError):
    """No candidate confirmed the master role on this probe pass.

    The one selection outcome a later pass can change: a candidate that timed out, or a
    failover caught between demoting the old master and promoting the new one. Split-brain
    stays the base class on purpose, so a caller that retries this subclass never retries
    two masters.
    """


class RuntimeVaultRedisUrlError(RuntimeVaultError):
    """A Redis URL candidate redis-py would misread or fail on. The message never quotes it."""


def default_redis_client_factory(url: str) -> Any:
    return redis.from_url(url, decode_responses=True)


def mask_redis_url(url: str) -> str:
    """Render a Redis URL for logs/errors with any credentials stripped.

    Keeps scheme/host/port/db (useful to tell candidates apart) but never emits
    userinfo — a Redis URL's password is the only secret it carries.

    An unencoded '/', '?' or '#' in the password ends the authority early: the rest of the
    password, the '@' and the host land in the path, query or fragment, and what is left in
    front parses as host:port — so `redis://u:9/rest@h/0` used to come back verbatim. An '@'
    after the authority is that signature, and none of such a URL is rendered. The port is
    parsed inside the try for the same reason: its ValueError quotes the text it could not
    parse, which there is the front of the password.
    """
    try:
        parts = urlsplit(url)
        host = parts.hostname or ""
        port = parts.port
    except Exception:
        return "<redis-candidate>"
    if not parts.scheme and not parts.netloc:
        return "<redis-candidate>"
    if "@" in parts.path or "@" in parts.query or "@" in parts.fragment:
        return "<redis-candidate>"
    netloc = f"{host}:{port}" if port is not None else host
    if parts.username is not None or parts.password is not None:
        netloc = f"***@{netloc}"
    return urlunsplit((parts.scheme, netloc, parts.path, "", ""))


def redis_urls_from_env() -> list[str] | None:
    """Return Redis URL candidates from WM_RUNTIME_VAULT_REDIS_URL, or None.

    Supplying the URL via environment keeps the Redis password out of process
    argv, which any local user can read through world-readable
    /proc/<pid>/cmdline on a shared host. Candidates are whitespace-separated
    so an HA pair fits in one variable (a comma may legally appear in userinfo).
    Unset or blank reads as "not configured"; an explicit --redis-url flag always
    takes precedence at the call sites.

    The split is unambiguous only for well-formed URLs. A password with an
    unencoded space splits into a front that is itself a valid URL —
    `redis://user:48213` is host `user`, port 48213 — and a tail that starts in
    the middle of the password. Recognizing the front is impossible (it reads as
    an ordinary host), so the tail is what gets refused: it cannot carry a
    `scheme://`, and every candidate must be redis://, rediss:// or unix://.

    A candidate with any other scheme or none, or a redis:// or rediss:// one
    whose path is not empty, '/' or '/<db>' or whose port does not parse, raises
    RuntimeVaultRedisUrlError naming the variable and the candidate's position —
    never the value, which carries the password. Whether a db is given at all is
    left to the deployment checks.
    """
    raw = os.environ.get(REDIS_URL_ENV)
    if raw is None:
        return None
    urls = raw.split()
    for position, url in enumerate(urls, start=1):
        if _malformed_redis_candidate(url):
            raise RuntimeVaultRedisUrlError(
                f"{REDIS_URL_ENV} candidate #{position} is not a well-formed redis:// URL "
                "(the scheme must be redis://, rediss:// or unix://, the path empty or "
                "/<db number>, and the port a number); candidates are separated by "
                "whitespace, not commas, so whitespace in a password must be percent-encoded"
            )
    return urls or None


def _malformed_redis_candidate(url: str) -> bool:
    try:
        parts = urlsplit(url)
        # unix:// is not checked: its path is the socket file and ?db= the db.
        if parts.scheme == "unix":
            return False
        # Anything else that is not redis(s):// is refused, scheme-less included: that
        # is the tail of a password split at a space (see redis_urls_from_env).
        if parts.scheme not in _TCP_REDIS_SCHEMES:
            return True
        # Parsed on access: ValueError unless it is a number in 0-65535.
        _ = parts.port
    except ValueError:
        return True
    return _REDIS_DB_PATH_RE.fullmatch(parts.path) is None


async def open_vault_redis_client(
    redis_url: str | list[str],
    *,
    redis_client_factory: RedisClientFactory | None = None,
) -> Any:
    """Construct the single Redis client both CLIs use.

    A single candidate is probed defensively: a confirmed replica fails loud because
    reads could otherwise succeed while every audit-stream write is dropped. Probe
    failure or an unknown role preserves compatibility by warning and continuing.
    Two or more candidates retain strict master selection: zero or multiple masters
    fail closed, and every discarded candidate is closed.
    """
    factory = redis_client_factory or default_redis_client_factory
    urls = _coerce_candidate_urls(redis_url)
    if len(urls) == 1:
        return await _open_single_candidate(urls[0], factory)
    return await _select_master_client(urls, factory)


async def _open_single_candidate(url: str, factory: RedisClientFactory) -> Any:
    client = factory(url)
    masked = mask_redis_url(url)
    try:
        role = await asyncio.wait_for(
            _probe_role(client), timeout=_probe_timeout_seconds()
        )
    except Exception as exc:
        _log_probe_event(
            "runtime_vault_redis_single_probe_failure",
            level=logging.WARNING,
            runtime_vault_candidate=masked,
            runtime_vault_error_kind=_describe_error(exc),
        )
        return client
    if role in _ROLE_REPLICAS:
        _log_probe_event(
            "runtime_vault_redis_single_replica",
            level=logging.ERROR,
            runtime_vault_candidate=masked,
        )
        await _safe_aclose(client)
        raise RuntimeVaultRedisMasterError(
            f"single Redis candidate is a replica, not a master: {masked}"
        )
    if role != _ROLE_MASTER:
        _log_probe_event(
            "runtime_vault_redis_single_role_unknown",
            level=logging.WARNING,
            runtime_vault_candidate=masked,
            runtime_vault_role=role,
        )
    return client


async def _select_master_client(urls: list[str], factory: RedisClientFactory) -> Any:
    opened: list[Any] = []
    outcomes: list[tuple[str, str]] = []
    masters: list[Any] = []
    selected: Any = None
    timeout = _probe_timeout_seconds()
    try:
        for url in urls:
            masked = mask_redis_url(url)
            try:
                client = factory(url)
            except Exception as exc:
                outcomes.append((masked, _describe_error(exc)))
                continue
            opened.append(client)
            try:
                role = await asyncio.wait_for(_probe_role(client), timeout=timeout)
            except Exception as exc:
                outcomes.append((masked, _describe_error(exc)))
                continue
            outcomes.append((masked, f"role={role}"))
            if role == _ROLE_MASTER:
                masters.append(client)
        if len(masters) != 1:
            detail = ", ".join(f"{masked}={outcome}" for masked, outcome in outcomes)
            if not masters:
                _log_probe_event(
                    "runtime_vault_redis_no_master",
                    level=logging.WARNING,
                    candidate_count=len(urls),
                )
                raise RuntimeVaultRedisNoMasterError(
                    f"no Redis master found among {len(urls)} candidate(s): {detail}"
                )
            _log_probe_event(
                "runtime_vault_redis_split_brain",
                level=logging.WARNING,
                candidate_count=len(urls),
                master_count=len(masters),
            )
            raise RuntimeVaultRedisMasterError(
                "multiple Redis masters found (split-brain) among "
                f"{len(urls)} candidate(s): {detail}"
            )
        selected = masters[0]
        _log_probe_event(
            "runtime_vault_redis_master_selected",
            level=logging.INFO,
            candidate_count=len(urls),
        )
        return selected
    finally:
        for client in opened:
            if client is not selected:
                await _safe_aclose(client)


async def _probe_role(client: Any) -> str:
    role_method = getattr(client, "role", None)
    if callable(role_method):
        result = role_method()
        if isawaitable(result):
            result = await result
        return _role_from_role_command(result)
    info_method = getattr(client, "info", None)
    if callable(info_method):
        result = info_method("replication")
        if isawaitable(result):
            result = await result
        return _role_from_info(result)
    raise RuntimeVaultRedisMasterError(
        "runtime vault redis client exposes neither ROLE nor INFO replication"
    )


def _role_from_role_command(result: Any) -> str:
    if isinstance(result, (list, tuple)) and result:
        return _normalize_role(result[0])
    return "unknown"


def _role_from_info(result: Any) -> str:
    if isinstance(result, dict):
        for key, value in result.items():
            if _normalize_role(key) == "role":
                return _normalize_role(value)
    return "unknown"


def _normalize_role(value: Any) -> str:
    if isinstance(value, bytes):
        return value.decode("utf-8", "replace").strip().lower()
    return str(value).strip().lower()


def _describe_error(exc: BaseException) -> str:
    # Class name only: a Redis error message can carry connection context, so
    # never fold the raw exception text (or the URL) into probe output.
    return type(exc).__name__


async def _safe_aclose(client: Any) -> None:
    aclose = getattr(client, "aclose", None)
    if aclose is None:
        return
    try:
        result = aclose()
        if isawaitable(result):
            await result
    except Exception as exc:
        # Failing to close a discarded probe candidate must not mask the
        # selection outcome; record the class only, never the URL.
        _log_probe_event(
            "runtime_vault_redis_probe_close_failure",
            level=logging.WARNING,
            runtime_vault_error_kind=_describe_error(exc),
        )


def _probe_timeout_seconds() -> float:
    raw = os.environ.get(REDIS_PROBE_TIMEOUT_ENV)
    if raw is None or raw.strip() == "":
        return DEFAULT_REDIS_PROBE_TIMEOUT_SECONDS
    stripped = raw.strip()
    try:
        value = float(stripped)
    except ValueError:
        return _rejected_probe_timeout(stripped, "not a number")
    if not math.isfinite(value) or value <= 0:
        return _rejected_probe_timeout(stripped, "not a finite positive number")
    if value > MAX_REDIS_PROBE_TIMEOUT_SECONDS:
        _log_probe_event(
            "runtime_vault_redis_probe_timeout_clamped",
            level=logging.WARNING,
            runtime_vault_env_var=REDIS_PROBE_TIMEOUT_ENV,
            runtime_vault_rejected_value=stripped,
            runtime_vault_effective_seconds=MAX_REDIS_PROBE_TIMEOUT_SECONDS,
        )
        return MAX_REDIS_PROBE_TIMEOUT_SECONDS
    return value


def _rejected_probe_timeout(raw_value: str, reason: str) -> float:
    # The probe timeout is an operator-set number (not a secret), so naming the
    # rejected value here lets a typo surface instead of silently falling back.
    _log_probe_event(
        "runtime_vault_redis_probe_timeout_invalid",
        level=logging.WARNING,
        runtime_vault_env_var=REDIS_PROBE_TIMEOUT_ENV,
        runtime_vault_rejected_value=raw_value,
        runtime_vault_reason=reason,
        runtime_vault_effective_seconds=DEFAULT_REDIS_PROBE_TIMEOUT_SECONDS,
    )
    return DEFAULT_REDIS_PROBE_TIMEOUT_SECONDS


def _coerce_candidate_urls(redis_url: str | list[str]) -> list[str]:
    raw = [redis_url] if isinstance(redis_url, str) else list(redis_url)
    urls: list[str] = []
    seen: set[str] = set()
    for position, item in enumerate(raw, start=1):
        candidate = item.strip()
        if not candidate or candidate in seen:
            # Drop blanks and exact duplicates (an operator typo like
            # `--redis-url X --redis-url X` must not read as a second master and
            # trip the split-brain guard); order of first occurrence is kept.
            continue
        # The same shape check redis_urls_from_env applies, for a --redis-url flag or a
        # direct caller: a comma-joined pair given as one flag otherwise opens DB 0 on the
        # first host. Refused before any client is built, by position, never quoting it.
        if _malformed_redis_candidate(candidate):
            raise RuntimeVaultRedisUrlError(
                f"Redis URL candidate #{position} is not a well-formed redis:// URL "
                "(the scheme must be redis://, rediss:// or unix://, the path empty or "
                "/<db number>, and the port a number); give each candidate its own "
                "--redis-url rather than joining them with commas or spaces"
            )
        seen.add(candidate)
        urls.append(candidate)
    if not urls:
        raise RuntimeVaultRedisMasterError("at least one redis url is required")
    return urls


def _log_probe_event(event: str, *, level: int, **extra: object) -> None:
    _LOGGER.log(
        level,
        event,
        extra={
            "runtime_vault_event": event,
            **extra,
        },
    )
