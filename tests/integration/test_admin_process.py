"""`python -m wm_runtime_vault.admin` as a real process: where it listens, and when it won't start.

The start-up path is the one thing the in-thread server in the other admin tests does not
exercise: __main__ picks the bind address, and a refusal there is an exit code and a line
on stderr. Neither Redis nor PostgreSQL is contacted at start, so no docker is needed.
"""

from __future__ import annotations

import os
import socket
import subprocess
import sys
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("psycopg")

import httpx  # noqa: E402

from tests.integration._admin_harness import (  # noqa: E402
    ADMIN_ENV_NAMES,
    KEY_PREFIX,
    OPERATOR,
    OPERATOR_PASSWORD,
    SESSION_KEY,
    UNUSED_DSN,
    operators_line,
)
from wm_runtime_vault.admin.config import (  # noqa: E402
    BASE_PATH,
    DATABASE_URL_ENV,
    KEY_PREFIX_ENV,
    LOGIN_MAX_FAILURES_PER_ACCOUNT_ENV,
    LOGIN_PATH,
    OPERATORS_ENV,
    PORT_ENV,
    RETIRED_LOGIN_MAX_FAILURES_GLOBAL_ENV,
    SESSION_KEY_ENV,
    SESSION_PATH,
    UI_DIST_ENV,
)
from wm_runtime_vault.redis_client import REDIS_URL_ENV  # noqa: E402

START_TIMEOUT_SECONDS = 20.0
CANARY = "CANARY-startup-value"
FULL_SALT = "A" * 22  # 16 bytes
FULL_HASH = "A" * 43  # 32 bytes
# A documentation address (RFC 5737), as nginx would forward a client's.
FORWARDED_CLIENT = "203.0.113.9"


def _free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


def _env(**overrides: str | None) -> dict[str, str]:
    env = {name: value for name, value in os.environ.items() if name not in ADMIN_ENV_NAMES}
    values: dict[str, str | None] = {
        PORT_ENV: str(_free_port()),
        KEY_PREFIX_ENV: KEY_PREFIX,
        OPERATORS_ENV: operators_line(),
        SESSION_KEY_ENV: SESSION_KEY,
        DATABASE_URL_ENV: UNUSED_DSN,
        REDIS_URL_ENV: "redis://127.0.0.1:1/0",
    }
    values.update(overrides)
    env.update({name: value for name, value in values.items() if value is not None})
    return env


@contextmanager
def _running(env: dict[str, str]) -> Iterator[subprocess.Popen[str]]:
    process = subprocess.Popen(
        [sys.executable, "-m", "wm_runtime_vault.admin"],
        env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    try:
        yield process
    finally:
        process.terminate()
        try:
            process.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate()


def _non_loopback_address() -> str | None:
    # UDP connect sends nothing; it only asks the kernel which local address would route out.
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
        try:
            probe.connect(("192.0.2.1", 9))
        except OSError:
            return None
        address = probe.getsockname()[0]
    return None if address.startswith("127.") else address


def _wait_until_listening(process: subprocess.Popen[str], port: int) -> None:
    deadline = time.monotonic() + START_TIMEOUT_SECONDS
    while True:
        assert process.poll() is None, process.stderr.read() if process.stderr else ""
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.5):
                return
        except OSError:
            assert time.monotonic() < deadline, "the admin app never listened on 127.0.0.1"
            time.sleep(0.1)


def test_the_server_listens_on_loopback_only() -> None:
    address = _non_loopback_address()
    assert address is not None, "this host has no non-loopback IPv4 address to probe from"
    env = _env()
    port = int(env[PORT_ENV])
    with _running(env) as process:
        _wait_until_listening(process, port)
        response = httpx.get(f"http://127.0.0.1:{port}{SESSION_PATH}", timeout=10.0)
        assert response.status_code == 401  # serving, and gated
        with pytest.raises(ConnectionRefusedError):
            with socket.create_connection((address, port), timeout=2.0):
                pass


def test_behind_the_ingress_proxy_no_forwarded_header_is_trusted(tmp_path: Path) -> None:
    """The process the public port's nginx fronts (kv#80): a forwarded client address never
    reaches its log — every client is 127.0.0.1 here — and a redirect is a path, so it
    needs no forwarded scheme or host to stay on the public address."""
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<html>UI</html>", encoding="utf-8")
    env = _env(**{UI_DIST_ENV: str(dist)})
    port = int(env[PORT_ENV])
    proxied = {
        "host": "127.0.0.1:18443",  # nginx rewrites Host to the loopback upstream
        "x-forwarded-for": FORWARDED_CLIENT,
        "x-forwarded-proto": "https",
    }
    with _running(env) as process:
        _wait_until_listening(process, port)
        response = httpx.get(f"http://127.0.0.1:{port}{BASE_PATH}", headers=proxied, timeout=10.0)
        process.terminate()
        _, log = process.communicate(timeout=10)
    assert response.status_code == 307
    assert response.headers["location"] == f"{BASE_PATH}/"
    access = [line for line in log.splitlines() if '"uvicorn.access"' in line]
    assert access, log  # the request was logged, so the absence below is a real check
    assert all("127.0.0.1:" in line for line in access), access
    assert FORWARDED_CLIENT not in log


def test_a_restart_clears_a_sign_in_lockout() -> None:
    """The documented out-of-band recovery (kv#80): anyone who knows an operator's name can
    lock that account, and the counters live in process memory, so a restart over SSH
    (`systemctl --user restart`) lets the operator back in."""
    env = _env(**{LOGIN_MAX_FAILURES_PER_ACCOUNT_ENV: "1"})
    port = int(env[PORT_ENV])
    url = f"http://127.0.0.1:{port}{LOGIN_PATH}"
    wrong = {"user": OPERATOR, "password": "not the password"}
    right = {"user": OPERATOR, "password": OPERATOR_PASSWORD}
    with _running(env) as process:
        _wait_until_listening(process, port)
        assert httpx.post(url, json=wrong, timeout=10.0).status_code == 401
        assert httpx.post(url, json=right, timeout=10.0).status_code == 429
    with _running(env) as process:  # the same environment, a new process
        _wait_until_listening(process, port)
        assert httpx.post(url, json=right, timeout=10.0).status_code == 200


@pytest.mark.parametrize(
    ("overrides", "named"),
    [
        ({PORT_ENV: None}, PORT_ENV),
        ({KEY_PREFIX_ENV: None}, KEY_PREFIX_ENV),
        ({OPERATORS_ENV: None}, OPERATORS_ENV),
        ({SESSION_KEY_ENV: None}, SESSION_KEY_ENV),
        ({DATABASE_URL_ENV: None}, DATABASE_URL_ENV),
        ({REDIS_URL_ENV: None}, REDIS_URL_ENV),
        ({OPERATORS_ENV: f"alice:{CANARY}"}, OPERATORS_ENV),
        # CANARY is valid base64url (15 bytes): a truncated hash, then a short salt.
        ({OPERATORS_ENV: f"alice:scrypt$16384$8$1${FULL_SALT}${CANARY}"}, OPERATORS_ENV),
        ({OPERATORS_ENV: f"alice:scrypt$16384$8$1${CANARY}${FULL_HASH}"}, OPERATORS_ENV),
        # Comma-joined candidates. Without a db the app used to start and answer every
        # Redis-backed request with a 500; with one it used to run on DB 0.
        ({REDIS_URL_ENV: f"redis://u:{CANARY}@127.0.0.1:1/0,redis://u:{CANARY}@127.0.0.1:2/0"}, REDIS_URL_ENV),
        ({REDIS_URL_ENV: f"redis://u:{CANARY}@127.0.0.1:1,redis://u:{CANARY}@127.0.0.1:2"}, REDIS_URL_ENV),
        ({SESSION_KEY_ENV: f"short-{CANARY}"}, SESSION_KEY_ENV),
        ({DATABASE_URL_ENV: f"host=db password={CANARY} 'unterminated"}, DATABASE_URL_ENV),
        # Removed in kv#80; a deployment still setting it is told, not ignored.
        ({RETIRED_LOGIN_MAX_FAILURES_GLOBAL_ENV: CANARY}, RETIRED_LOGIN_MAX_FAILURES_GLOBAL_ENV),
    ],
)
def test_a_missing_or_unusable_required_value_stops_the_process(
    overrides: dict[str, str | None], named: str
) -> None:
    result = subprocess.run(
        [sys.executable, "-m", "wm_runtime_vault.admin"],
        env=_env(**overrides), capture_output=True, text=True, timeout=60, check=False,
    )
    assert result.returncode == 2, result.stderr
    assert "refusing to start" in result.stderr and named in result.stderr
    assert CANARY not in result.stderr + result.stdout
