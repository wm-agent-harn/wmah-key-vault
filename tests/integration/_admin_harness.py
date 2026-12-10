"""Harness for the admin app tests: the real app, served over real HTTP, on a real socket.

Every request in these tests goes through uvicorn bound to 127.0.0.1 and an httpx client —
what reaches the wire (status, Set-Cookie attributes, Cache-Control, the body) is the
thing under test, and an in-process test client is exactly where those stop being
observed. The Redis behind the app is either the repo's FakeRedis or a disposable docker
Redis with real ACLs; tests take the `backend` fixture and run against both.

Import only after `pytest.importorskip("fastapi")`: this module needs the admin extra.
"""

from __future__ import annotations

import asyncio
import copy
import secrets
import subprocess
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from functools import cache
from pathlib import Path
from typing import Any

import httpx
import pytest
import redis.asyncio as redis
import uvicorn
from redis.exceptions import NoPermissionError

from tests.integration._docker_lane import (
    REQUIRE_REDIS_ENV,
    lane_unavailable,
    require_docker,
)
from tests.integration._fake_redis import FakeRedis, SharedRedisState
from tests.integration.test_real_redis_contracts import (
    REDIS_IMAGE,
    _wait_for_redis_ready,
)
from wm_runtime_vault.admin import auth
from wm_runtime_vault.admin.app import create_app
from wm_runtime_vault.admin.config import (
    API_PREFIX,
    AUDIT_STATEMENT_TIMEOUT_ENV,
    COOKIE_SECURE_ENV,
    CSRF_HEADER_NAME,
    DATABASE_URL_ENV,
    DEV_KEY_ENV,
    KEY_PREFIX_ENV,
    LOGIN_PATH,
    MASTER_KEY_FILE_ENV,
    OPERATORS_ENV,
    PORT_ENV,
    RETIRED_LOGIN_MAX_FAILURES_GLOBAL_ENV,
    RETIRED_LOGIN_MAX_FAILURES_PER_ACCOUNT_ENV,
    RETIRED_LOGIN_WINDOW_SECONDS_ENV,
    SESSION_COOKIE_NAME,
    SESSION_KEY_ENV,
    SESSION_PATH,
    SESSION_TTL_ENV,
    UI_DIST_ENV,
    AdminConfig,
    load_config,
)
from wm_runtime_vault.master_key import (
    DEV_ONLY_MASTER_KEY_FILE_NAME,
    DEV_ONLY_MASTER_KEY_SUBDIR,
)
from wm_runtime_vault.redis_client import REDIS_URL_ENV, RedisClientFactory
from wm_runtime_vault.store import RuntimeVaultStore, vault_audit_stream_key

OPERATOR = "alice"
OTHER_OPERATOR = "bob"
# Test-only credentials and keys: generated for this suite, never used anywhere else.
OPERATOR_PASSWORD = "correct horse battery staple"
OTHER_OPERATOR_PASSWORD = "another staple, also test only"
SESSION_KEY = "admin-harness-session-key-0123456789abcdef"
KEY_PREFIX = "wmahtest"
STREAM_KEY = vault_audit_stream_key(KEY_PREFIX)
# Parses as a DSN and is never connected to unless a test calls a PostgreSQL route.
UNUSED_DSN = "postgresql://nobody@127.0.0.1:1/unused"
SERVER_START_TIMEOUT_SECONDS = 10.0

ADMIN_ENV_NAMES = (
    PORT_ENV,
    KEY_PREFIX_ENV,
    OPERATORS_ENV,
    SESSION_KEY_ENV,
    SESSION_TTL_ENV,
    DATABASE_URL_ENV,
    AUDIT_STATEMENT_TIMEOUT_ENV,
    MASTER_KEY_FILE_ENV,
    DEV_KEY_ENV,
    UI_DIST_ENV,
    COOKIE_SECURE_ENV,
    RETIRED_LOGIN_MAX_FAILURES_GLOBAL_ENV,
    RETIRED_LOGIN_MAX_FAILURES_PER_ACCOUNT_ENV,
    RETIRED_LOGIN_WINDOW_SECONDS_ENV,
    REDIS_URL_ENV,
)

REDIS_PASSWORDS = {
    "root": "rv_root_local_pw",  # harness only: flush, read the stream, snapshot
    "admin": "rv_admin_local_pw",  # the app's shape: vault keys and the audit stream
    "nostream": "rv_nostream_local_pw",  # vault keys only: every XADD is refused
    "norole": "rv_norole_local_pw",  # the app's keys, but ROLE is refused: master unconfirmable
}
REDIS_ACL_LINES = [
    "user default off",
    f"user rv_root on >{REDIS_PASSWORDS['root']} ~* &* +@all",
    (
        f"user rv_admin on >{REDIS_PASSWORDS['admin']} "
        f"~{KEY_PREFIX}:runtime_vault:* ~{STREAM_KEY} +@all"
    ),
    f"user rv_nostream on >{REDIS_PASSWORDS['nostream']} ~{KEY_PREFIX}:runtime_vault:* +@all",
    (
        f"user rv_norole on >{REDIS_PASSWORDS['norole']} "
        f"~{KEY_PREFIX}:runtime_vault:* ~{STREAM_KEY} +@all -role"
    ),
]


@cache
def operators_line() -> str:
    return ";".join(
        [
            auth.format_operator(OPERATOR, OPERATOR_PASSWORD),
            auth.format_operator(OTHER_OPERATOR, OTHER_OPERATOR_PASSWORD),
        ]
    )


def admin_config(
    monkeypatch: pytest.MonkeyPatch, *, redis_url: str, **overrides: str | None
) -> AdminConfig:
    """Set exactly this environment (overrides map env NAME -> value, None = unset) and
    load it through the real parser."""
    for name in ADMIN_ENV_NAMES:
        monkeypatch.delenv(name, raising=False)
    env: dict[str, str | None] = {
        PORT_ENV: "1",
        KEY_PREFIX_ENV: KEY_PREFIX,
        OPERATORS_ENV: operators_line(),
        SESSION_KEY_ENV: SESSION_KEY,
        DATABASE_URL_ENV: UNUSED_DSN,
        REDIS_URL_ENV: redis_url,
    }
    env.update(overrides)
    for name, value in env.items():
        if value is not None:
            monkeypatch.setenv(name, value)
    return load_config()


def install_dev_master_key(home: Path, monkeypatch: pytest.MonkeyPatch) -> bytes:
    """A throwaway master key at the dev path under a temporary HOME."""
    monkeypatch.setenv("HOME", str(home))
    key_dir = home / DEV_ONLY_MASTER_KEY_SUBDIR
    key_dir.mkdir(parents=True, exist_ok=True)
    key = secrets.token_bytes(32)
    (key_dir / DEV_ONLY_MASTER_KEY_FILE_NAME).write_bytes(key)
    return key


@contextmanager
def serve(app: Any) -> Iterator[str]:
    """Run the app under uvicorn on 127.0.0.1:<ephemeral> in a thread; yield its base URL."""
    server = uvicorn.Server(
        uvicorn.Config(app, host="127.0.0.1", port=0, lifespan="on", log_config=None)
    )
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + SERVER_START_TIMEOUT_SECONDS
    while not server.started:
        assert thread.is_alive(), "uvicorn exited before it started serving"
        assert time.monotonic() < deadline, "uvicorn did not start in time"
        time.sleep(0.01)
    port = server.servers[0].sockets[0].getsockname()[1]
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        server.should_exit = True
        thread.join(timeout=SERVER_START_TIMEOUT_SECONDS)
        assert not thread.is_alive(), "uvicorn did not shut down"


class AdminClient:
    """httpx against one served app, carrying a session cookie and CSRF token by hand —
    explicit headers rather than a cookie jar, so each test states what it sends."""

    def __init__(self, base_url: str) -> None:
        self.base_url = base_url
        self.cookie: str | None = None
        self.csrf: str | None = None

    def request(
        self,
        method: str,
        path: str,
        *,
        json: Any = None,
        content: bytes | None = None,
        headers: dict[str, str] | None = None,
        params: dict[str, Any] | None = None,
        with_session: bool = True,
        with_csrf: bool = True,
    ) -> httpx.Response:
        sent = dict(headers or {})
        if with_session and self.cookie is not None:
            sent.setdefault("cookie", f"{SESSION_COOKIE_NAME}={self.cookie}")
        if with_csrf and self.csrf is not None:
            sent.setdefault(CSRF_HEADER_NAME, self.csrf)
        return httpx.request(
            method,
            f"{self.base_url}{path}",
            json=json,
            content=content,
            headers=sent,
            params=params,
            timeout=30.0,
        )

    def get(self, path: str, **kwargs: Any) -> httpx.Response:
        return self.request("GET", path, **kwargs)

    def post(self, path: str, **kwargs: Any) -> httpx.Response:
        return self.request("POST", path, **kwargs)

    def login(
        self, user: str = OPERATOR, password: str = OPERATOR_PASSWORD
    ) -> httpx.Response:
        response = self.request(
            "POST", LOGIN_PATH, json={"user": user, "password": password}, with_session=False
        )
        if response.status_code == 200:
            self.cookie = session_cookie_value(response)
            self.csrf = response.json()["csrf"]
        return response

    def signed_in(self, user: str = OPERATOR, password: str = OPERATOR_PASSWORD) -> AdminClient:
        response = self.login(user, password)
        assert response.status_code == 200, response.text
        session = self.get(SESSION_PATH)
        assert session.status_code == 200, session.text
        assert session.json()["csrf"] == self.csrf
        return self


def session_cookie_value(response: httpx.Response) -> str:
    header = response.headers.get("set-cookie")
    assert header, "sign-in issued no cookie — every case after it would test nothing"
    name, _, rest = header.partition("=")
    assert name == SESSION_COOKIE_NAME
    return rest.split(";", 1)[0]


def secret_url(path: str, suffix: str = "") -> str:
    return f"{API_PREFIX}/secrets/{path}{suffix}"


# --- Redis backends -------------------------------------------------------------------------


class StreamFakeRedis(FakeRedis):
    """FakeRedis plus XADD into a list shared by every client of one backend."""

    def __init__(self, state: SharedRedisState, stream: list[dict[str, str]]) -> None:
        super().__init__(state)
        self.stream = stream

    async def xadd(self, key: str, fields: dict[str, str]) -> str:
        assert key == STREAM_KEY
        self.stream.append(dict(fields))
        return f"{len(self.stream)}-0"


class NoRoleFakeRedis(StreamFakeRedis):
    """The fake form of an ACL user without ROLE: every role probe is refused."""

    async def role(self) -> list[Any]:
        raise NoPermissionError("this user has no permissions to run the 'role' command")


class FakeBackend:
    name = "fake"

    def __init__(self) -> None:
        self.state = SharedRedisState()
        self.stream: list[dict[str, str]] = []
        self.clients: list[FakeRedis] = []

    def url(self, user: str = "admin") -> str:
        return f"redis://{user}@fake.invalid:6379/0"

    def factory(self, user: str = "admin") -> RedisClientFactory | None:
        def make(_url: str) -> FakeRedis:
            # "nostream" has no xadd at all, the client-side form of a refused XADD;
            # "norole" refuses ROLE, so no client of it can confirm the master role.
            client: FakeRedis
            if user == "admin":
                client = StreamFakeRedis(self.state, self.stream)
            elif user == "norole":
                client = NoRoleFakeRedis(self.state, self.stream)
            else:
                client = FakeRedis(self.state)
            self.clients.append(client)
            return client

        return make

    def entries(self) -> list[dict[str, str]]:
        return [dict(entry) for entry in self.stream]

    def snapshot(self) -> Any:
        return copy.deepcopy((dict(self.state.hashes), dict(self.state.sets)))

    def seed(self, master_key: bytes, path: str, value: str, version: str, *, activate: bool) -> None:
        asyncio.run(_seed(StreamFakeRedis(self.state, self.stream), master_key, path, value, version, activate))

    def add_raw_path(self, path: str) -> None:
        self.state.sets[f"{KEY_PREFIX}:runtime_vault:paths"].add(path)


class RealBackend:
    name = "real"

    def __init__(self, urls: dict[str, str]) -> None:
        self.urls = urls

    def url(self, user: str = "admin") -> str:
        return self.urls[user]

    def factory(self, user: str = "admin") -> RedisClientFactory | None:
        return None

    def reset(self) -> None:
        async def flush() -> None:
            async with _client(self.urls["root"]) as root:
                await root.flushall()

        asyncio.run(flush())

    def entries(self) -> list[dict[str, str]]:
        async def read() -> list[dict[str, str]]:
            async with _client(self.urls["root"]) as root:
                return [fields for _id, fields in await root.xrange(STREAM_KEY)]

        return asyncio.run(read())

    def snapshot(self) -> Any:
        async def read() -> dict[str, Any]:
            state: dict[str, Any] = {}
            async with _client(self.urls["root"]) as root:
                async for key in root.scan_iter(match=f"{KEY_PREFIX}:runtime_vault:*"):
                    kind = await root.type(key)
                    state[key] = (
                        await root.hgetall(key) if kind == "hash" else sorted(await root.smembers(key))
                    )
            return state

        return asyncio.run(read())

    def seed(self, master_key: bytes, path: str, value: str, version: str, *, activate: bool) -> None:
        async def write() -> None:
            async with _client(self.urls["admin"]) as client:
                await _seed(client, master_key, path, value, version, activate)

        asyncio.run(write())

    def add_raw_path(self, path: str) -> None:
        async def add() -> None:
            async with _client(self.urls["root"]) as root:
                await root.sadd(f"{KEY_PREFIX}:runtime_vault:paths", path)

        asyncio.run(add())


class _client:
    """`async with _client(url) as c` — a decode_responses client closed on exit."""

    def __init__(self, url: str) -> None:
        self._client = redis.from_url(url, decode_responses=True)

    async def __aenter__(self) -> Any:
        return self._client

    async def __aexit__(self, *_exc: object) -> None:
        await self._client.aclose()


async def _seed(
    client: Any, master_key: bytes, path: str, value: str, version: str, activate: bool
) -> None:
    env, service, name = path.split("/", 2)
    store = RuntimeVaultStore(client, key_prefix=KEY_PREFIX, master_key=master_key)
    await store.write_secret(
        path=path,
        value=value,
        env=env,
        service=service,
        secret_name=name,
        version=version,
        activate=activate,
        actor="seed",
    )


def docker(*args: str, check: bool = False) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["docker", *args], capture_output=True, text=True, check=check)


def start_redis_container(config_dir: Path, extra_conf: list[str] | None = None) -> str:
    """A disposable Redis with this harness's ACL users; returns the container id."""
    config_dir.mkdir(parents=True)
    (config_dir / "redis.conf").write_text(
        "\n".join(
            [
                "port 6379",
                "bind 0.0.0.0",
                "protected-mode no",
                "aclfile /usr/local/etc/redis/users.acl",
                # Lets either node be turned into a replica of the other mid-test.
                "masteruser rv_root",
                f"masterauth {REDIS_PASSWORDS['root']}",
                *(extra_conf or []),
            ]
        ),
        encoding="utf-8",
    )
    (config_dir / "users.acl").write_text("\n".join(REDIS_ACL_LINES), encoding="utf-8")
    result = docker(
        "run", "--rm", "-d", "-p", "127.0.0.1::6379",
        "-v", f"{config_dir}:/usr/local/etc/redis:ro",
        REDIS_IMAGE, "redis-server", "/usr/local/etc/redis/redis.conf",
    )
    if result.returncode != 0:
        lane_unavailable(
            f"failed to start a Redis container: {result.stderr.strip()}",
            require_env=REQUIRE_REDIS_ENV,
        )
    return result.stdout.strip()


def redis_urls_for(container_id: str) -> dict[str, str]:
    port = docker("port", container_id, "6379/tcp", check=True).stdout.strip().rsplit(":", 1)[1]
    return {
        user: f"redis://rv_{user}:{password}@127.0.0.1:{port}/0"
        for user, password in REDIS_PASSWORDS.items()
    }


def container_ip(container_id: str) -> str:
    ip = docker(
        "inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
        container_id, check=True,
    ).stdout.strip()
    assert ip, "the container has no bridge IP"
    return ip


@pytest.fixture(scope="module")
def real_redis_urls(tmp_path_factory: pytest.TempPathFactory) -> Iterator[dict[str, str]]:
    require_docker(require_env=REQUIRE_REDIS_ENV, purpose="admin app tests against real Redis")
    container_id = start_redis_container(tmp_path_factory.mktemp("admin-redis") / "conf")
    try:
        urls = redis_urls_for(container_id)
        _wait_for_redis_ready(urls["root"])
        yield urls
    finally:
        docker("rm", "-f", "-v", container_id)


@pytest.fixture(params=["fake", "real"])
def backend(request: pytest.FixtureRequest) -> FakeBackend | RealBackend:
    if request.param == "fake":
        return FakeBackend()
    real = RealBackend(request.getfixturevalue("real_redis_urls"))
    real.reset()
    return real


@contextmanager
def running_app(
    backend: FakeBackend | RealBackend,
    monkeypatch: pytest.MonkeyPatch,
    *,
    redis_user: str = "admin",
    **env: str | None,
) -> Iterator[AdminClient]:
    config = admin_config(monkeypatch, redis_url=backend.url(redis_user), **env)
    app = create_app(config, redis_client_factory=backend.factory(redis_user))
    with serve(app) as base_url:
        yield AdminClient(base_url)


def no_plaintext(text: str, *values: str) -> None:
    for value in values:
        assert value not in text, "a secret value reached a response body"
    # The envelope's own field names: if any of these appear, an envelope leaked.
    for marker in ('"ciphertext"', '"nonce"', "envelope"):
        assert marker not in text, f"envelope material ({marker}) reached a response body"
