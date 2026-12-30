"""The vault admin HTTP API (kv#69).

Request path, outermost first:

  _ErrorBoundary   an unmapped exception becomes a bare 500, logged without its message
  _HostAllowlist   Host must name loopback (DNS-rebinding defence)
  _RelativeLocation  a redirect names a path, never the loopback origin it was built from
  _BodyLimit       request bodies are capped before anything reads them
  _SessionGate     every /api and /auth route needs a signed session, and every
                   state-changing one a CSRF token bound to it — except sign-in itself
  routes           the store, called with provenance=admin_ui and the operator as actor

There is no DELETE route: removing a secret is not something this app does.
"""

from __future__ import annotations

import json
import logging
import math
import time
import traceback
from collections.abc import Awaitable, Callable, Iterator
from contextlib import asynccontextmanager, contextmanager
from dataclasses import asdict
from datetime import datetime
from pathlib import Path
from typing import Any, Literal, TypeVar
from urllib.parse import urlsplit, urlunsplit

import psycopg
from fastapi import Depends, FastAPI, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field
from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import TimeoutError as RedisTimeoutError
from starlette.exceptions import HTTPException
from starlette.middleware import Middleware
from starlette.middleware.gzip import DEFAULT_EXCLUDED_CONTENT_TYPES, GZipMiddleware
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from wm_runtime_vault.admin import auth
from wm_runtime_vault.admin._log import log_event
from wm_runtime_vault.admin.audit_pg import (
    AuditBucketsQuery,
    AuditCursor,
    AuditFilters,
    AuditReader,
)
from wm_runtime_vault.admin.config import (
    ADMIN_PROVENANCE,
    ADMIN_SERVICE_SEGMENT,
    ALLOWED_HOSTNAMES,
    API_PREFIX,
    AUDIT_BUCKET_MIN_SECONDS,
    AUDIT_BUCKETS_MAX,
    AUDIT_PAGE_DEFAULT_LIMIT,
    AUDIT_PAGE_MAX_LIMIT,
    AUTH_PREFIX,
    BASE_PATH,
    CSRF_HEADER_NAME,
    LOG_NAME_MAX_CHARS,
    LOGIN_BODY_MAX_BYTES,
    LOGIN_MEDIA_TYPE,
    LOGIN_PATH,
    LOGOUT_PATH,
    MAX_INFLIGHT_VERIFY,
    REQUEST_BODY_MAX_BYTES,
    SECRET_VALUE_MAX_BYTES,
    SESSION_COOKIE_NAME,
    SESSION_PATH,
    UI_CACHE_CONTROL,
    UI_HASHED_CACHE_CONTROL,
    UI_HASHED_DIR,
    VERIFY_BUSY_RETRY_AFTER_SECONDS,
    AdminConfig,
)
from wm_runtime_vault.admin.redis_access import VaultRedis
from wm_runtime_vault.master_key import (
    RuntimeVaultMasterKeySourceError,
    load_master_key,
    resolve_master_key_file,
)
from wm_runtime_vault.models import (
    RuntimeVaultAuditError,
    RuntimeVaultCryptoError,
    RuntimeVaultNoActiveVersionError,
    RuntimeVaultNotFoundError,
    RuntimeVaultPermissionError,
    RuntimeVaultSecretMetadata,
    RuntimeVaultVersionConflictError,
)
from wm_runtime_vault.redis_client import (
    RedisClientFactory,
    RuntimeVaultRedisMasterError,
)
from wm_runtime_vault.store import (
    REVEAL_REASON_MAX_LENGTH,
    RuntimeVaultStore,
    build_runtime_vault_path,
    canonical_reveal_reason,
    canonical_runtime_vault_path,
    canonical_specific_version,
)

_T = TypeVar("_T")
_SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})


class ApiError(Exception):
    """A refusal with a stable machine code. Messages are fixed text, never request data."""

    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        *,
        headers: dict[str, str] | None = None,
    ) -> None:
        super().__init__(code)
        self.status = status
        self.code = code
        self.message = message
        self.headers = headers


def _error_response(
    status: int, code: str, message: str, headers: dict[str, str] | None = None
) -> JSONResponse:
    return JSONResponse({"error": code, "message": message}, status_code=status, headers=headers)


# --- middleware -----------------------------------------------------------------------------


class _ErrorBoundary:
    """An exception nothing mapped becomes a bare 500, logged by class and frames only.

    Left to Starlette, ServerErrorMiddleware re-raises it for uvicorn to print, and that
    traceback carries the exception's message — the one output channel here that no
    allow-list governs. The frames (file, line, function, source line) stay for diagnosis;
    the message does not.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        started = False

        async def tracking_send(message: Message) -> None:
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
            await send(message)

        try:
            await self.app(scope, receive, tracking_send)
        except Exception as exc:  # logged below; a started response cannot be replaced
            log_event(
                "vault_admin_unhandled_error",
                logging.ERROR,
                error_class=type(exc).__name__,
                method=scope.get("method"),
                route=scope.get("path"),
                frames=traceback.format_tb(exc.__traceback__),
            )
            if not started:
                await _error_response(
                    500, "internal_error", "the request failed; the server log has the details"
                )(scope, receive, send)


class _HostAllowlist:
    """Refuse a request unless its Host header names loopback — the DNS-rebinding defence.

    Only the HOSTNAME is compared, never the port, and that refines plan v3 §2 ("port from
    env") on purpose. The operator picks the local end of the tunnel
    (`ssh -L <local>:127.0.0.1:<app>`), so the browser's Host carries the operator's local
    port, not the app's: pinning the app's port would refuse every legitimate tunnelled
    request. And the port adds nothing against rebinding — a page that rebinds
    evil.example to 127.0.0.1 still sends `Host: evil.example:<port>`, which the hostname
    alone refuses. The ingress nginx in front of the public port rewrites Host to the
    loopback upstream, so the same rule admits it (kv#80).
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        hosts = [value for name, value in scope["headers"] if name == b"host"]
        if len(hosts) != 1 or _hostname(hosts[0].decode("latin-1")) not in ALLOWED_HOSTNAMES:
            log_event("vault_admin_host_rejected", logging.WARNING, route=scope.get("path"))
            await _error_response(
                400, "host_not_allowed", "this app answers only to a loopback Host"
            )(scope, receive, send)
            return
        await self.app(scope, receive, send)


def _hostname(host: str) -> str | None:
    """The hostname of a Host header value, lower-cased; None when it is not well-formed."""
    host = host.strip().lower()
    if host.startswith("["):
        end = host.find("]")
        if end == -1:
            return None
        name, rest = host[: end + 1], host[end + 1 :]
    else:
        name, colon, port = host.partition(":")
        rest = f":{port}" if colon else ""
    if rest and not (rest.startswith(":") and rest[1:].isascii() and rest[1:].isdigit()):
        return None
    return name


class _RelativeLocation:
    """Send a redirect to this app as a path, never as the loopback URL it was built from.

    Starlette builds the Location of its own redirects — the router's slash redirect
    (`/vault-admin` → `/vault-admin/`) and StaticFiles' directory redirect — from the scheme
    and Host the request arrived with. Behind the ingress nginx those are `http` and the
    loopback Host it rewrites to, so the browser would be sent to
    `http://127.0.0.1:<port>/…`: nginx repairs that only while its `proxy_redirect` default
    matches, i.e. while proxy_pass names exactly the Host it sends (kv#80). A path resolves
    against the URL the browser used, over the public port and the tunnel alike, without
    trusting a forwarded header (`proxy_headers=False`, __main__.py).

    Only a Location naming a loopback host is rewritten: _HostAllowlist admits no other
    Host, so that is every Location the app builds for itself. And not when its path starts
    `//` or `/\\`: alone, that path is what a browser reads as another host
    (`//evil.example/x`), so it keeps the loopback URL it came with (kv#80 1R).
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def relative_send(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = [
                    (name, _relative_location(value) if name.lower() == b"location" else value)
                    for name, value in message.get("headers", [])
                ]
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, relative_send)


def _relative_location(value: bytes) -> bytes:
    # urlsplit drops tabs and newlines as a browser does, so `/\t/host` is seen as `//host`.
    location = urlsplit(value.decode("latin-1"))
    if _hostname(location.netloc) not in ALLOWED_HOSTNAMES:
        return value
    if location.path.startswith(("//", "/\\")):
        return value
    return urlunsplit(("", "", location.path or "/", location.query, location.fragment)).encode(
        "latin-1"
    )


class _BodyLimit:
    """Cap request bodies before anything buffers them: 8 KiB for sign-in, which needs no
    more and is reachable without a session, and REQUEST_BODY_MAX_BYTES elsewhere."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        limit = LOGIN_BODY_MAX_BYTES if scope["path"] == LOGIN_PATH else REQUEST_BODY_MAX_BYTES
        for name, value in scope["headers"]:
            if name == b"content-length" and value.isdigit() and int(value) > limit:
                await _error_response(
                    413, "body_too_large", f"request bodies here are at most {limit} bytes"
                )(scope, receive, send)
                return
        received = 0

        async def limited_receive() -> Message:
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > limit:
                    # An HTTPException, because FastAPI's body reader re-raises exactly that
                    # type and turns anything else into a 400.
                    raise HTTPException(status_code=413, detail="request body too large")
            return message

        await self.app(scope, limited_receive, send)


class _SessionGate:
    """One choke point for authentication and CSRF on every /api and /auth route.

    A middleware rather than a per-route dependency so that a route added later is covered
    without remembering to opt in, and so the session is checked before FastAPI parses a
    body (an unauthenticated request never reaches validation). The CSRF token is required
    on every method that may change state; SameSite=Strict is not relied on. Sign-in is the
    one exception: it is how a session is obtained.
    """

    def __init__(self, app: ASGIApp, *, session_key: str, operator_names: frozenset[str]) -> None:
        self.app = app
        self._session_key = session_key
        # The signature only proves the session was issued; the operator list says who may
        # still use it. Removing an operator and restarting must end their sessions even
        # though the session key (and so every signature) is unchanged.
        self._operator_names = operator_names

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or not _governed(scope["path"]):
            await self.app(scope, receive, send)
            return
        send = _no_store(send)
        if scope["path"] == LOGIN_PATH:
            await self.app(scope, receive, send)
            return
        request = Request(scope)
        token = request.cookies.get(SESSION_COOKIE_NAME)
        user = auth.read_session(self._session_key, token, int(time.time()))
        if user is None or token is None:
            await _error_response(401, "unauthenticated", "sign in first")(scope, receive, send)
            return
        if user not in self._operator_names:
            log_event("vault_admin_session_operator_removed", logging.WARNING, user=user)
            await _error_response(401, "unauthenticated", "sign in first")(scope, receive, send)
            return
        if scope["method"] not in _SAFE_METHODS and not auth.csrf_matches(
            self._session_key, token, request.headers.get(CSRF_HEADER_NAME)
        ):
            log_event(
                "vault_admin_csrf_rejected",
                logging.WARNING,
                user=user,
                method=scope["method"],
                route=scope["path"],
            )
            await _error_response(
                403, "csrf_token_invalid", f"send the session's CSRF token in {CSRF_HEADER_NAME}"
            )(scope, receive, send)
            return
        state = scope.setdefault("state", {})
        state["vault_admin_user"] = user
        state["vault_admin_session"] = token
        await self.app(scope, receive, send)


def _governed(path: str) -> bool:
    return any(
        path == prefix or path.startswith(f"{prefix}/") for prefix in (API_PREFIX, AUTH_PREFIX)
    )


def _no_store(send: Send) -> Send:
    async def wrapped(message: Message) -> None:
        if message["type"] == "http.response.start":
            headers = list(message.get("headers", []))
            if not any(name.lower() == b"cache-control" for name, _ in headers):
                headers.append((b"cache-control", b"no-store"))
            message = {**message, "headers": headers}
        await send(message)

    return wrapped


# --- the built UI -----------------------------------------------------------------------------


class _UiFiles(StaticFiles):
    """The built UI's files, each with how long a browser may keep it (config.py UI_*)."""

    async def get_response(self, path: str, scope: Scope) -> Response:
        response = await super().get_response(path, scope)
        hashed = Path(path).parts[:1] == (UI_HASHED_DIR,)
        response.headers["cache-control"] = UI_HASHED_CACHE_CONTROL if hashed else UI_CACHE_CONTROL
        # One tag names a file's plain bytes and its gzipped ones, so it may not be a strong
        # one: a client may resume a cut download by a strong tag, and would join the two
        # (RFC 9110 §8.8.3.3, §13.1.5). A redirect has none.
        etag = response.headers.get("etag")
        if etag is not None:
            response.headers["etag"] = f"W/{etag}"
        return response


def _ui_app(dist: Path) -> ASGIApp:
    """The built UI, gzipped: these files are the same for everyone and hold no secret.

    Wrapped around this mount and never added to the app's middleware. An API or sign-in
    response carries secrets and the CSRF token, and the length of a compressed body leaks
    what it holds to whoever can repeat a chosen text in it (BREACH).

    A type Python cannot name is sent as it is: before 3.14 that is woff2, which is
    compressed already. A file is read in pieces of FileResponse.chunk_size; each full one is
    compressed in a thread, so that fetching the UI, which needs no session, does not hold up
    the requests of those who have one.
    """
    return GZipMiddleware(
        _UiFiles(directory=dist, html=True),
        thread_minimum_size=FileResponse.chunk_size,
        exclude_content_types=(*DEFAULT_EXCLUDED_CONTENT_TYPES, "application/octet-stream"),
    )


# --- request bodies ---------------------------------------------------------------------------


class _WriteSecretBody(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    path: str
    value: str = Field(repr=False)
    activate: bool = False


class _ActivateBody(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    version: str


class _RevealBody(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    reason: str
    version: str | None = None


# --- the app ----------------------------------------------------------------------------------


def create_app(
    config: AdminConfig,
    *,
    redis_client_factory: RedisClientFactory | None = None,
) -> FastAPI:
    vault_redis = VaultRedis(config.redis_urls, client_factory=redis_client_factory)
    audit = AuditReader(
        config.database_url, statement_timeout_ms=config.audit_statement_timeout_ms
    )
    verify_gate = auth.VerifyGate(MAX_INFLIGHT_VERIFY)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):  # type: ignore[no-untyped-def]
        try:
            yield
        finally:
            await vault_redis.aclose()

    async def redis_unavailable(_request: Request, exc: Exception) -> JSONResponse:
        await vault_redis.invalidate()
        log_event("vault_admin_redis_unavailable", logging.WARNING, error_class=type(exc).__name__)
        return _error_response(503, "redis_unavailable", "no confirmed Redis master is reachable")

    app = FastAPI(
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        middleware=[
            Middleware(_ErrorBoundary),
            Middleware(_HostAllowlist),
            Middleware(_RelativeLocation),
            Middleware(_BodyLimit),
            Middleware(
                _SessionGate,
                session_key=config.session_key,
                operator_names=frozenset(operator.user for operator in config.operators),
            ),
        ],
        exception_handlers={
            RequestValidationError: _validation_error,
            ApiError: _api_error,
            RuntimeVaultNotFoundError: _fixed(404, "not_found", "no such secret or version"),
            # A NotFound subclass, matched first by its own class: the path exists but has
            # no active version, so there is nothing to switch off (deactivate).
            RuntimeVaultNoActiveVersionError: _fixed(
                409, "no_active_version", "this path has no active version to switch off"
            ),
            RuntimeVaultPermissionError: _fixed(
                403, "redis_permission_denied", "the Redis account refused this operation"
            ),
            RuntimeVaultVersionConflictError: _fixed(
                409, "version_conflict", "that version already exists; retry"
            ),
            RuntimeVaultCryptoError: _fixed(
                500, "vault_record_unreadable", "a stored record could not be read or decrypted"
            ),
            # An OperationalError subclass, matched first by its own class: the database
            # answered, but a statement ran past audit_statement_timeout_ms.
            psycopg.errors.QueryCanceled: _fixed(
                503,
                "audit_query_timeout",
                "the audit query ran past its time limit; narrow the period or conditions",
            ),
            psycopg.OperationalError: _fixed(
                503, "audit_database_unavailable", "the audit database is not reachable"
            ),
            RuntimeVaultRedisMasterError: redis_unavailable,
            RedisConnectionError: redis_unavailable,
            RedisTimeoutError: redis_unavailable,
        },
    )

    def keyless_store(client: Any) -> RuntimeVaultStore:
        return RuntimeVaultStore(client, key_prefix=config.key_prefix, provenance=ADMIN_PROVENANCE)

    async def run_keyed(operation: Callable[[RuntimeVaultStore], Awaitable[_T]]) -> _T:
        # The key is read from its file for this one request, before Redis is touched, and
        # nothing outside this call keeps a reference to it. That bounds how long it is
        # reachable from Python; it does not wipe it from memory (README, "Admin app").
        master_key = _request_master_key(config)
        store = RuntimeVaultStore(
            await vault_redis.master_client(),
            key_prefix=config.key_prefix,
            master_key=master_key,
            provenance=ADMIN_PROVENANCE,
        )
        del master_key
        try:
            return await operation(store)
        finally:
            del store

    def session_body(token: str, user: str) -> dict[str, Any]:
        return {
            "user": user,
            "csrf": auth.csrf_token(config.session_key, token),
            "key_prefix": config.key_prefix,
            # The limits GET /audit/buckets enforces, so the UI decides with the backend's
            # numbers whether a window can be drawn, and how finely.
            "audit_limits": {
                "bucket_min_seconds": AUDIT_BUCKET_MIN_SECONDS,
                "buckets_max": AUDIT_BUCKETS_MAX,
            },
        }

    # --- auth ---------------------------------------------------------------------------

    @app.post(LOGIN_PATH)
    async def login(request: Request) -> JSONResponse:
        # Before anything else: text/plain, urlencoded and multipart are what a page on
        # another site can make an operator's browser send without a preflight, and this app
        # answers no preflight — so requiring JSON keeps such a page from submitting sign-ins
        # through that browser at all. It no longer guards a failure limit (kv#86 removed
        # it); what it still stops is a cross-site page trying passwords, or taking the verify
        # slots, from the operator's browser — over the SSH tunnel, a path the internet lacks.
        if _media_type(request.headers.get("content-type")) != LOGIN_MEDIA_TYPE:
            raise ApiError(
                415, "unsupported_media_type", f"send the sign-in as {LOGIN_MEDIA_TYPE}"
            )
        if not verify_gate.try_acquire():
            log_event("vault_admin_login_busy", logging.WARNING)
            raise ApiError(
                503,
                "busy",
                "too many sign-ins are being checked; retry shortly",
                headers={"retry-after": str(VERIFY_BUSY_RETRY_AFTER_SECONDS)},
            )
        try:
            user, password = _login_credentials(await request.body())
            if not await auth.verify_password(config.operators, user, password):
                _log_login_failure(user, "invalid_credentials")
                raise ApiError(401, "invalid_credentials", "operator name or password is wrong")
        finally:
            verify_gate.release()
        token = auth.sign_session(
            config.session_key, user, int(time.time()) + config.session_ttl_seconds
        )
        log_event("vault_admin_login_success", logging.INFO, user=user)
        response = JSONResponse(session_body(token, user))
        _set_session_cookie(
            response, token, max_age=config.session_ttl_seconds, secure=config.cookie_secure
        )
        return response

    @app.get(SESSION_PATH)
    async def session(request: Request, user: str = Depends(_current_user)) -> dict[str, Any]:
        return session_body(request.state.vault_admin_session, user)

    @app.post(LOGOUT_PATH)
    async def logout(user: str = Depends(_current_user)) -> Response:
        log_event("vault_admin_logout", logging.INFO, user=user)
        response = Response(status_code=204)
        _set_session_cookie(response, "", max_age=0, secure=config.cookie_secure)
        return response

    # --- metadata (keyless) -------------------------------------------------------------

    @app.get(f"{API_PREFIX}/inventory")
    async def inventory(user: str = Depends(_current_user)) -> dict[str, Any]:
        store = keyless_store(await vault_redis.master_client())
        return {"key_prefix": config.key_prefix, "secrets": await _inventory(store, user)}

    @app.get(f"{API_PREFIX}/secrets/{{env}}/{{service}}/{{name}}")
    async def secret_detail(
        env: str, service: str, name: str, user: str = Depends(_current_user)
    ) -> dict[str, Any]:
        path = _path_from_segments(env, service, name)
        env, service, name = path.split("/", 2)
        store = keyless_store(await vault_redis.master_client())
        with _refused_input():
            versions = await store.list_secret_versions(
                env=env, service=service, secret_name=name, actor=user
            )
        if not versions:
            raise ApiError(404, "not_found", "no such secret or version")
        return _secret_view(path, versions)

    # --- mutations and reveal (master key) ----------------------------------------------

    @app.post(f"{API_PREFIX}/secrets")
    async def write_secret(
        body: _WriteSecretBody, user: str = Depends(_current_user)
    ) -> dict[str, Any]:
        path = _canonical_path(body.path)
        env, service, name = path.split("/", 2)
        _check_value(body.value)
        with _refused_input():
            metadata = await run_keyed(
                lambda store: store.write_secret(
                    path=path,
                    value=body.value,
                    env=env,
                    service=service,
                    secret_name=name,
                    activate=body.activate,
                    actor=user,
                )
            )
        return {**asdict(metadata), "restart_required": service == ADMIN_SERVICE_SEGMENT}

    @app.post(f"{API_PREFIX}/secrets/{{env}}/{{service}}/{{name}}/activate")
    async def activate(
        env: str,
        service: str,
        name: str,
        body: _ActivateBody,
        user: str = Depends(_current_user),
    ) -> dict[str, Any]:
        path = _path_from_segments(env, service, name)
        env, service, name = path.split("/", 2)
        version = _canonical_version(body.version)
        with _refused_input():
            activation = await run_keyed(
                lambda store: store.set_active_version(
                    env=env, service=service, secret_name=name, version=version, actor=user
                )
            )
        return {**asdict(activation), "restart_required": service == ADMIN_SERVICE_SEGMENT}

    @app.post(f"{API_PREFIX}/secrets/{{env}}/{{service}}/{{name}}/deactivate")
    async def deactivate(
        env: str,
        service: str,
        name: str,
        user: str = Depends(_current_user),
    ) -> dict[str, Any]:
        path = _path_from_segments(env, service, name)
        env, service, name = path.split("/", 2)
        # The app's own secrets reach it only at start, and a path with no active version
        # stops that start: switching one off here would lock the app out at its next
        # restart, with nothing left in this UI to switch it back on. Refused before the key
        # is read or Redis is touched, so the refusal writes and records nothing.
        if service == ADMIN_SERVICE_SEGMENT:
            raise ApiError(
                403,
                "own_secret_refused",
                "the app's own secrets are not switched off here: its next start would fail",
            )
        with _refused_input():
            deactivation = await run_keyed(
                lambda store: store.deactivate_secret(path, actor=user)
            )
        return asdict(deactivation)

    @app.post(f"{API_PREFIX}/secrets/{{env}}/{{service}}/{{name}}/reveal")
    async def reveal(
        env: str,
        service: str,
        name: str,
        body: _RevealBody,
        user: str = Depends(_current_user),
    ) -> JSONResponse:
        path = _path_from_segments(env, service, name)
        try:
            _refuse_nul(body.reason)
            reason = canonical_reveal_reason(body.reason)
        except ValueError:
            raise ApiError(
                400,
                "reason_invalid",
                f"a reason is required, at most {REVEAL_REASON_MAX_LENGTH} characters",
            ) from None
        version = _canonical_version(body.version) if body.version is not None else None

        async def disclose(store: RuntimeVaultStore) -> Any:
            try:
                return await store.reveal_version(path, version, actor=user, reason=reason)
            except RuntimeVaultAuditError:
                # The record of this reveal did not land, so nothing is disclosed. The held
                # connection is dropped as well: the usual cause is a node that stopped
                # being master, and the next request should select again.
                await vault_redis.invalidate()
                log_event("vault_admin_reveal_withheld", logging.ERROR, user=user, path=path)
                raise ApiError(
                    503,
                    "audit_unavailable",
                    "the reveal could not be recorded, so nothing was disclosed",
                ) from None

        with _refused_input():
            resolved = await run_keyed(disclose)
        return JSONResponse(
            {
                "path": resolved.path,
                "version": resolved.version,
                "value": resolved.value,
                "is_active": resolved.is_active,
                "key_id": resolved.key_id,
                "created_at": resolved.created_at,
            },
            headers={"cache-control": "no-store"},
        )

    # --- audit (PostgreSQL) -------------------------------------------------------------

    @app.get(f"{API_PREFIX}/audit")
    async def audit_search(
        _user: str = Depends(_current_user),
        env: str | None = None,
        service: str | None = None,
        path: str | None = None,
        actor: str | None = None,
        action: str | None = None,
        operation: str | None = None,
        result: str | None = None,
        since: datetime | None = None,
        until: datetime | None = None,
        cursor: str | None = None,
        limit: int = Query(AUDIT_PAGE_DEFAULT_LIMIT, ge=1, le=AUDIT_PAGE_MAX_LIMIT),
        hide_runner_reads: Literal["0", "1"] = "0",
    ) -> dict[str, Any]:
        for name, moment in (("since", since), ("until", until)):
            if moment is not None and moment.tzinfo is None:
                raise ApiError(400, "invalid_time", f"{name} must carry a UTC offset")
        try:
            _refuse_nul(*(v for v in (env, service, path, actor, action, operation, result) if v))
        except ValueError:
            raise ApiError(
                400, "invalid_filter", "filters must not contain NUL (0x00)"
            ) from None
        try:
            position = AuditCursor.decode(cursor) if cursor else None
        except ValueError:
            raise ApiError(400, "invalid_cursor", "the cursor is not one this app issued") from None
        return await audit.search(
            AuditFilters(
                limit=limit,
                env=env,
                service=service,
                path=path,
                actor=actor,
                action=action,
                operation=operation,
                result=result,
                since=since,
                until=until,
                cursor=position,
                hide_runner_reads=hide_runner_reads == "1",
            )
        )

    @app.get(f"{API_PREFIX}/audit/buckets")
    async def audit_buckets(
        _user: str = Depends(_current_user),
        env: str | None = None,
        service: str | None = None,
        path: str | None = None,
        actor: str | None = None,
        action: str | None = None,
        operation: str | None = None,
        result: str | None = None,
        since: datetime = Query(),
        until: datetime = Query(),
        bucket_seconds: int = Query(ge=AUDIT_BUCKET_MIN_SECONDS),
        hide_runner_reads: Literal["0", "1"] = "0",
    ) -> dict[str, Any]:
        # PostgreSQL only, like the search: counting the projection never reads the vault.
        _require_offsets(since, until)
        try:
            _refuse_nul(*(v for v in (env, service, path, actor, action, operation, result) if v))
        except ValueError:
            raise ApiError(
                400, "invalid_filter", "filters must not contain NUL (0x00)"
            ) from None
        _bucket_window(since, until, bucket_seconds)
        return await audit.buckets(
            AuditBucketsQuery(
                since=since,
                until=until,
                bucket_seconds=bucket_seconds,
                env=env,
                service=service,
                path=path,
                actor=actor,
                action=action,
                operation=operation,
                result=result,
                hide_runner_reads=hide_runner_reads == "1",
            )
        )

    @app.get(f"{API_PREFIX}/audit/path-series")
    async def audit_path_series(
        _user: str = Depends(_current_user),
        since: datetime = Query(),
        until: datetime = Query(),
        bucket_seconds: int = Query(ge=AUDIT_BUCKET_MIN_SECONDS),
    ) -> dict[str, Any]:
        # PostgreSQL only, like the buckets, and refused by the same rules in the same order;
        # it takes no filter, so there is no NUL check between them.
        _require_offsets(since, until)
        _bucket_window(since, until, bucket_seconds)
        return await audit.path_series(since=since, until=until, bucket_seconds=bucket_seconds)

    @app.get(f"{API_PREFIX}/overview")
    async def overview(user: str = Depends(_current_user)) -> dict[str, Any]:
        # PostgreSQL first: if it is down, the request fails before any inventory read
        # emits an audit event for a page that was never served.
        recorded = await audit.overview()
        store = keyless_store(await vault_redis.master_client())
        secrets = await _inventory(store, user)
        return {
            "key_prefix": config.key_prefix,
            "master_key_source": config.master_key_source,
            # Counted from Redis, the source of truth — not reconstructed from audit rows,
            # which miss secrets written before the audit pipeline (ops-console#29).
            "inventory": {
                "secrets": len(secrets),
                "services": len({secret["service"] for secret in secrets}),
                "versions": sum(len(secret["versions"]) for secret in secrets),
                "without_active_version": sum(1 for s in secrets if s["active_version"] is None),
                "own_secrets": sum(1 for secret in secrets if secret["own_secret"]),
            },
            "audit": recorded["counts"],
            # The window of every *_24h figure in "audit", from the same statement:
            # [since, until), until = audit_counted_at, a whole second. Sent back unchanged as
            # the audit search's since/until, it lists exactly the rows a figure counted.
            "audit_counted_at": recorded["counted_at"],
            "audit_window": recorded["window"],
            "read_access_by_provenance": recorded["read_access_by_provenance"],
            "own_secret_writes": recorded["own_secret_writes"],
            "recent_events": recorded["recent_events"],
        }

    if config.ui_dist is not None:
        app.mount(BASE_PATH, _ui_app(config.ui_dist), name="ui")

    return app


# --- helpers ----------------------------------------------------------------------------------


def _current_user(request: Request) -> str:
    user = getattr(request.state, "vault_admin_user", None)
    if not user:
        raise ApiError(401, "unauthenticated", "sign in first")
    return str(user)


def _request_master_key(config: AdminConfig) -> bytes:
    """Load the master key for one request, or refuse with 503 naming which refusal it is.

    The two refusals send an operator different ways: "disabled" is how the app was
    deployed (keyless on purpose), "unavailable" is a key source that is set but broken.
    """
    if config.master_key_source == "disabled":
        raise ApiError(
            503,
            "master_key_disabled",
            "this deployment runs without the master key: writes, activation, deactivation and"
            " reveal are off",
        )
    try:
        return load_master_key(
            master_key_file=resolve_master_key_file(
                master_key_file=config.master_key_file,
                master_key_fd=None,
                dev_key=config.dev_key,
            ),
            master_key_fd=None,
            allow_dev_key=config.dev_key,
        )
    except RuntimeVaultMasterKeySourceError as exc:
        log_event(
            "vault_admin_master_key_unavailable", logging.ERROR, error_class=type(exc).__name__
        )
        raise ApiError(
            503, "master_key_unavailable", "the configured master key could not be loaded"
        ) from None


async def _inventory(store: RuntimeVaultStore, user: str) -> list[dict[str, Any]]:
    # One list event plus one inspect event per path, each carrying the operator — the
    # inventory discloses every version of every path, and every part of that is recorded.
    secrets = []
    for path in await store.list_all_paths(actor=user):
        env, service, name = path.split("/", 2)
        versions = await store.list_secret_versions(
            env=env, service=service, secret_name=name, actor=user
        )
        secrets.append(_secret_view(path, versions))
    return secrets


def _secret_view(path: str, versions: list[RuntimeVaultSecretMetadata]) -> dict[str, Any]:
    env, service, name = path.split("/", 2)
    active = next((version for version in versions if version.is_active), None)
    return {
        "path": path,
        "env": env,
        "service": service,
        "secret_name": name,
        "own_secret": service == ADMIN_SERVICE_SEGMENT,
        "active_version": active.version if active else None,
        "activated_at": active.activated_at if active else None,
        "activated_by": active.activated_by if active else None,
        "key_id": active.key_id if active else None,
        "versions": [
            {
                "version": version.version,
                "key_id": version.key_id,
                "created_at": version.created_at,
                "activated_at": version.activated_at,
                "activated_by": version.activated_by,
                "is_active": version.is_active,
            }
            for version in versions
        ],
    }


def _media_type(header: str | None) -> str:
    return (header or "").split(";", 1)[0].strip().lower()


def _login_credentials(body: bytes) -> tuple[str, str]:
    try:
        payload = json.loads(body)
    except (ValueError, UnicodeDecodeError):
        payload = None
    if (
        not isinstance(payload, dict)
        or not isinstance(payload.get("user"), str)
        or not isinstance(payload.get("password"), str)
    ):
        raise ApiError(400, "invalid_request", "send a JSON object with user and password")
    return payload["user"], payload["password"]


def _log_login_failure(user: str, reason: str) -> None:
    # The name comes from an unauthenticated body, so it is truncated; the password is
    # never logged, and the wording is the same whether or not the name exists.
    log_event(
        "vault_admin_login_failure",
        logging.WARNING,
        user=user[:LOG_NAME_MAX_CHARS],
        reason=reason,
    )


def _set_session_cookie(response: Response, token: str, *, max_age: int, secure: bool) -> None:
    # The clearing cookie carries the same Secure as the session it replaces.
    response.set_cookie(
        SESSION_COOKIE_NAME,
        token,
        max_age=max_age,
        path=BASE_PATH,
        httponly=True,
        secure=secure,
        samesite="strict",
    )


def _refuse_nul(*values: str) -> None:
    """Refuse U+0000 at the HTTP edge, whatever the store would do with it.

    PostgreSQL text cannot hold NUL, and one audit field carrying it stalls wmah-data's
    sink for every event after it. The store refuses it too (PR #68); this check does not
    lean on that. Raised as ValueError so each caller maps it to its own 400.
    """
    if any("\x00" in value for value in values):
        raise ValueError("NUL is not accepted")


def _require_offsets(since: datetime, until: datetime) -> None:
    """Refuse a naive bound, first: a naive and an aware datetime do not subtract, so any
    check that measures the window after this one would fail as a TypeError (a 500)."""
    for name, moment in (("since", since), ("until", until)):
        if moment.tzinfo is None:
            raise ApiError(400, "invalid_time", f"{name} must carry a UTC offset")


def _bucket_window(since: datetime, until: datetime, bucket_seconds: int) -> None:
    """Refuse a window the audit's bucket routes cannot cut: `[since, until)` must be
    non-empty, no shorter than one bucket, and cut into at most AUDIT_BUCKETS_MAX of them."""
    span_seconds = (until - since).total_seconds()
    # A stride longer than the window is refused too: it can only ever be one bar, and
    # past PostgreSQL's interval range it would surface as a driver error (a 500).
    if span_seconds <= 0 or bucket_seconds > span_seconds:
        raise ApiError(
            400,
            "invalid_range",
            "until must be after since, and bucket_seconds no longer than until - since",
        )
    if math.ceil(span_seconds / bucket_seconds) > AUDIT_BUCKETS_MAX:
        raise ApiError(
            400,
            "too_many_buckets",
            f"a window is cut into at most {AUDIT_BUCKETS_MAX} buckets",
        )


@contextmanager
def _refused_input() -> Iterator[None]:
    """A ValueError from the store, on input that came from the request, becomes a 400.

    The store says what it refused in its message; that message is not passed on, so the
    body repeats nothing the caller sent — the same rule as the 422 handler. Used only
    around store calls whose arguments come from the request: an inventory read that
    trips on a malformed stored path is a server fault and stays a 500.
    """
    try:
        yield
    except ValueError:
        log_event("vault_admin_input_refused_by_store", logging.WARNING)
        raise ApiError(400, "invalid_input", "the request was refused as invalid input") from None


def _canonical_path(path: str) -> str:
    try:
        _refuse_nul(path)
        return canonical_runtime_vault_path(path)
    except ValueError:
        raise ApiError(400, "invalid_path", "a path is env/service/secret_name") from None


def _path_from_segments(env: str, service: str, name: str) -> str:
    try:
        _refuse_nul(env, service, name)
        return build_runtime_vault_path(env=env, service=service, secret_name=name)
    except ValueError:
        raise ApiError(400, "invalid_path", "a path is env/service/secret_name") from None


def _canonical_version(version: str) -> str:
    try:
        _refuse_nul(version)
        return canonical_specific_version(version)
    except ValueError:
        raise ApiError(
            400, "invalid_version", "a version is non-empty, has no '/', and is not 'latest'"
        ) from None


def _check_value(value: str) -> None:
    if not value:
        raise ApiError(400, "value_required", "the secret value must not be empty")
    try:
        size = len(value.encode("utf-8"))
    except UnicodeEncodeError:
        raise ApiError(400, "value_not_text", "the secret value must be valid UTF-8 text") from None
    if size > SECRET_VALUE_MAX_BYTES:
        raise ApiError(
            413,
            "value_too_large",
            f"the secret value must be at most {SECRET_VALUE_MAX_BYTES} bytes",
        )


async def _validation_error(_request: Request, exc: RequestValidationError) -> JSONResponse:
    # FastAPI's own handler returns each error's `input`, and for a body that failed
    # validation that is the submitted body — a secret value or a reveal reason. Only the
    # error's type, location and fixed message are returned here.
    detail = [
        {"type": error.get("type"), "loc": list(error.get("loc", ())), "msg": error.get("msg")}
        for error in exc.errors()
    ]
    return JSONResponse(
        {"error": "invalid_request", "message": "the request did not validate", "detail": detail},
        status_code=422,
    )


async def _api_error(_request: Request, exc: ApiError) -> JSONResponse:
    return _error_response(exc.status, exc.code, exc.message, exc.headers)


def _fixed(
    status: int, code: str, message: str
) -> Callable[[Request, Exception], Awaitable[JSONResponse]]:
    async def handler(_request: Request, exc: Exception) -> JSONResponse:
        log_event(
            "vault_admin_request_refused",
            logging.WARNING,
            code=code,
            error_class=type(exc).__name__,
        )
        return _error_response(status, code, message)

    return handler
