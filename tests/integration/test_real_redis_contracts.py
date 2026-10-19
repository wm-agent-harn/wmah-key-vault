from __future__ import annotations

import asyncio
import json
import os
import socket
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path

import pytest
import redis.asyncio as redis

from tests.integration._docker_lane import REQUIRE_REDIS_ENV, lane_unavailable, require_docker
from tests.integration._fake_redis import runner_env
from wm_runtime_vault.bootstrap import RuntimeVaultRunnerError, prepare_runtime_vault_command
from wm_runtime_vault.models import RuntimeVaultNotFoundError
from wm_runtime_vault.redis_client import REDIS_URL_ENV
from wm_runtime_vault.store import RuntimeVaultStore

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
REDIS_IMAGE = os.environ.get("WM_RUNTIME_VAULT_TEST_REDIS_IMAGE", "redis:7.4-alpine")
ADMIN_USERNAME = "rv_admin"
ADMIN_PASSWORD = "rv_admin_local_pw"
GATEWAY_PASSWORD = "rv_gateway_local_pw"
BATCH_PASSWORD = "rv_batch_local_pw"
READY_TIMEOUT_SECONDS = 30.0
READY_POLL_SECONDS = 0.25
# Each attempt is bounded as well, and by the time that is left. Without it the deadline in
# the failure message is not the deadline enforced: redis-py applies its own socket timeout
# (5s, and unset entirely on versions this package still allows), so a single attempt against
# a port that accepts and never answers can outrun the whole budget.
READY_ATTEMPT_SECONDS = 2.0

# What redis-py 8 sends first is `HELLO 3 AUTH <user> <pass>`, and it does not fall back when
# that is refused -- so a fake that means to get past authentication has to answer it.
HELLO_REPLY = (
    b"%3\r\n$6\r\nserver\r\n$5\r\nredis\r\n"
    b"$7\r\nversion\r\n$5\r\n7.4.0\r\n"
    b"$5\r\nproto\r\n:3\r\n"
)


@pytest.fixture
def real_redis_urls(tmp_path: Path) -> Iterator[dict[str, str]]:
    require_docker(require_env=REQUIRE_REDIS_ENV, purpose="real Redis runtime-vault smoke tests")

    config_dir = tmp_path / "redis"
    config_dir.mkdir(parents=True)
    (config_dir / "redis.conf").write_text(
        "\n".join(
            [
                "port 6379",
                "bind 0.0.0.0",
                "protected-mode no",
                "aclfile /usr/local/etc/redis/users.acl",
            ]
        ),
        encoding="utf-8",
    )
    (config_dir / "users.acl").write_text(
        "\n".join(
            [
                "user default off",
                f"user {ADMIN_USERNAME} on >{ADMIN_PASSWORD} ~lag:runtime_vault:* +@all",
                "user rv_gateway on >rv_gateway_local_pw "
                "~lag:runtime_vault:secret:prod%2Fwm-lag%2F* +@connection +@read +acl|whoami",
                "user rv_batch on >rv_batch_local_pw "
                "~lag:runtime_vault:secret:prod%2Fwm-batch%2F* +@connection +@read +acl|whoami",
            ]
        ),
        encoding="utf-8",
    )
    run_result = subprocess.run(
        [
            "docker",
            "run",
            "--rm",
            "-d",
            "-p",
            "127.0.0.1::6379",
            "-v",
            f"{config_dir}:/usr/local/etc/redis:ro",
            REDIS_IMAGE,
            "redis-server",
            "/usr/local/etc/redis/redis.conf",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    if run_result.returncode != 0:
        lane_unavailable(
            f"failed to start Redis docker smoke container: {run_result.stderr.strip()}",
            require_env=REQUIRE_REDIS_ENV,
        )
    container_id = run_result.stdout.strip()
    try:
        port_result = subprocess.run(
            ["docker", "port", container_id, "6379/tcp"],
            capture_output=True,
            text=True,
            check=True,
        )
        host_port = port_result.stdout.strip().rsplit(":", 1)[1]
        urls = {
            "admin": f"redis://{ADMIN_USERNAME}:{ADMIN_PASSWORD}@127.0.0.1:{host_port}/0",
            "gateway": f"redis://rv_gateway:{GATEWAY_PASSWORD}@127.0.0.1:{host_port}/0",
            "batch": f"redis://rv_batch:{BATCH_PASSWORD}@127.0.0.1:{host_port}/0",
        }
        _wait_for_redis_ready(urls["admin"])
        yield urls
    finally:
        subprocess.run(
            ["docker", "rm", "-f", "-v", container_id],
            capture_output=True,
            text=True,
            check=False,
        )


def test_real_redis_mutation_and_runner_provenance_contracts(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    real_redis_urls: dict[str, str],
) -> None:
    monkeypatch.setattr("wm_runtime_vault.bootstrap.load_master_key", lambda **_kwargs: RAW_MASTER_KEY)

    async def scenario() -> None:
        admin_client = redis.from_url(real_redis_urls["admin"], decode_responses=True)
        try:
            admin_store = RuntimeVaultStore(admin_client, key_prefix="lag", master_key=RAW_MASTER_KEY)
            await admin_store.write_secret(
                path="prod/wm-lag/DATABASE_URL",
                value="postgres://gateway-user:pw@db/v1",
                env="prod",
                service="wm-lag",
                secret_name="DATABASE_URL",
                version="rv_real_gateway_v1",
                activate=False,
            )
            activation = await admin_store.activate_secret("prod/wm-lag/DATABASE_URL", "rv_real_gateway_v1")
            assert activation.version == "rv_real_gateway_v1"

            await admin_store.write_secret(
                path="prod/wm-batch/BATCH_TOKEN",
                value="batch-token-v1",
                env="prod",
                service="wm-batch",
                secret_name="BATCH_TOKEN",
                version="rv_real_batch_v1",
                activate=True,
            )
        finally:
            await admin_client.aclose()

        gateway_manifest = tmp_path / "gateway.runtime-vault.yaml"
        gateway_manifest.write_text("DATABASE_URL:\n  path: prod/wm-lag/DATABASE_URL\n", encoding="utf-8")
        batch_manifest = tmp_path / "batch.runtime-vault.yaml"
        batch_manifest.write_text("BATCH_TOKEN:\n  path: prod/wm-batch/BATCH_TOKEN\n", encoding="utf-8")

        prepared_gateway = await prepare_runtime_vault_command(
            redis_url=real_redis_urls["gateway"],
            redis_key_prefix="lag",
            manifest_path=str(gateway_manifest),
            argv=["python3", "-c", "print('ok')"],
            master_key_fd=3,
            base_env=runner_env(provenance="gateway_bootstrap"),
        )
        assert prepared_gateway.env["DATABASE_URL"] == "postgres://gateway-user:pw@db/v1"

        prepared_batch = await prepare_runtime_vault_command(
            redis_url=real_redis_urls["batch"],
            redis_key_prefix="lag",
            manifest_path=str(batch_manifest),
            argv=["python3", "-c", "print('ok')"],
            master_key_fd=3,
            base_env=runner_env(provenance="batch_bootstrap"),
        )
        assert prepared_batch.env["BATCH_TOKEN"] == "batch-token-v1"

        with pytest.raises(RuntimeVaultRunnerError, match="principal mismatch"):
            await prepare_runtime_vault_command(
                redis_url=real_redis_urls["gateway"],
                redis_key_prefix="lag",
                manifest_path=str(gateway_manifest),
                argv=["python3", "-c", "print('ok')"],
                master_key_fd=3,
                base_env=runner_env(provenance="batch_bootstrap"),
            )

    asyncio.run(scenario())


def test_real_redis_read_list_delete_contracts(
    real_redis_urls: dict[str, str],
) -> None:
    async def scenario() -> None:
        admin_client = redis.from_url(real_redis_urls["admin"], decode_responses=True)
        try:
            admin_store = RuntimeVaultStore(admin_client, key_prefix="lag", master_key=RAW_MASTER_KEY)
            await admin_store.write_secret(
                path="prod/wm-lag/DATABASE_URL",
                value="postgres://gateway-user:pw@db/v2",
                env="prod",
                service="wm-lag",
                secret_name="DATABASE_URL",
                version="rv_real_read_v1",
                activate=True,
            )
            await admin_store.write_secret(
                path="prod/wm-lag/API_TOKEN",
                value="api-token-v2",
                env="prod",
                service="wm-lag",
                secret_name="API_TOKEN",
                version="rv real delete v1",
                activate=True,
            )

            resolved = await admin_store.read_latest("prod/wm-lag/DATABASE_URL")
            assert resolved.value == "postgres://gateway-user:pw@db/v2"

            paths = await admin_store.list_paths("prod/wm-lag")
            assert paths == [
                "prod/wm-lag/API_TOKEN",
                "prod/wm-lag/DATABASE_URL",
            ]

            deletion = await admin_store.delete_secret("prod/wm-lag/API_TOKEN")
            assert deletion.deleted_versions == ("rv real delete v1",)
            assert deletion.active_version == "rv real delete v1"
            assert await admin_store.list_paths("prod/wm-lag") == ["prod/wm-lag/DATABASE_URL"]
            with pytest.raises(RuntimeVaultNotFoundError, match="runtime vault secret not found"):
                await admin_store.read_latest("prod/wm-lag/API_TOKEN")
        finally:
            await admin_client.aclose()

    asyncio.run(scenario())


def test_real_redis_delete_cleans_stale_path_index_entries(
    real_redis_urls: dict[str, str],
) -> None:
    async def scenario() -> None:
        admin_client = redis.from_url(real_redis_urls["admin"], decode_responses=True)
        try:
            admin_store = RuntimeVaultStore(admin_client, key_prefix="lag", master_key=RAW_MASTER_KEY)
            stale_path = "prod/wm-lag/STALE_ONLY"
            await admin_client.sadd(admin_store.all_paths_key, stale_path)

            assert await admin_store.list_paths("prod/wm-lag") == [stale_path]

            deletion = await admin_store.delete_secret(stale_path)
            assert deletion.deleted_versions == ()
            assert deletion.active_version is None
            assert await admin_store.list_paths("prod/wm-lag") == []
            with pytest.raises(RuntimeVaultNotFoundError, match="runtime vault secret not found"):
                await admin_store.delete_secret(stale_path)
        finally:
            await admin_client.aclose()

    asyncio.run(scenario())


def test_real_redis_a_comma_joined_url_env_is_refused_before_connecting(
    real_redis_urls: dict[str, str],
) -> None:
    # The installed console script, run the way an operator runs it: URL in the environment.
    wmah_secret = Path(sys.executable).with_name("wmah-secret")
    base = real_redis_urls["admin"].rsplit("/", 1)[0]

    def run(value: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [str(wmah_secret), "--redis-key-prefix", "lag", "list", "prod/wm-lag"],
            env={**os.environ, REDIS_URL_ENV: value},
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )

    async def scenario() -> tuple[subprocess.CompletedProcess[str], ...]:
        observer = redis.from_url(real_redis_urls["admin"], decode_responses=True)

        async def connections_received() -> int:
            return int((await observer.info("stats"))["total_connections_received"])

        try:
            before = await connections_received()
            refused = run(f"{base}/13,{base}/13")
            assert await connections_received() == before
            # Control: the same candidate, well formed. The counter does see the CLI arrive.
            accepted = run(f"{base}/13")
            assert await connections_received() > before
        finally:
            await observer.aclose()
        return refused, accepted

    refused, accepted = asyncio.run(scenario())
    assert refused.returncode == 1, refused.stderr
    assert f"{REDIS_URL_ENV} candidate #1 is not a well-formed" in refused.stderr
    assert "Traceback" not in refused.stderr
    assert ADMIN_PASSWORD not in refused.stderr + refused.stdout
    assert accepted.returncode == 0, accepted.stderr
    assert json.loads(accepted.stdout) == {"prefix": "prod/wm-lag", "paths": []}


@contextmanager
def _fake_redis(
    handle: Callable[[socket.socket, threading.Event], None],
) -> Iterator[int]:
    """A listener on a free port, torn down deterministically.

    close() does not wake a thread already parked in accept(), so the loop polls and checks a
    flag between polls. Left to the close alone the thread outlives the test, and the file
    descriptor number it is still parked on is free for something else to be handed.
    """
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(8)
    listener.settimeout(0.1)
    stop = threading.Event()

    def serve() -> None:
        while not stop.is_set():
            try:
                connection, _ = listener.accept()
            except TimeoutError:
                continue
            except OSError:
                return
            try:
                handle(connection, stop)
            finally:
                connection.close()

    worker = threading.Thread(target=serve, daemon=True)
    worker.start()
    try:
        yield int(listener.getsockname()[1])
    finally:
        stop.set()
        # Closed before the join, not after the assertion: a listener left open because the
        # assertion fired would leak the descriptor into every test that follows, and closing
        # it is also what wakes an accept() that is between polls.
        listener.close()
        worker.join(timeout=5)
        assert not worker.is_alive(), "the fake Redis thread outlived the test"


def _accept_and_drop(connection: socket.socket, stop: threading.Event) -> None:
    """docker-proxy's window: the port answers and the connection then goes away."""


def _finish_the_handshake_then_go_quiet(
    connection: socket.socket, stop: threading.Event
) -> None:
    """Connected and authenticated -- and no command ever comes back.

    This is the half of the claim a dropped connection cannot test: authenticating is not
    evidence of readiness either. The connection is held open rather than closed, because
    closing it would answer the probe -- with an error, but an answer. Polling with a short
    timeout keeps that hold from outliving the test.
    """
    connection.settimeout(0.2)
    while not stop.is_set():
        try:
            request = connection.recv(4096)
        except TimeoutError:
            continue
        except OSError:
            return
        if not request:
            return
        if b"HELLO" in request:
            connection.sendall(HELLO_REPLY)
        elif b"PING" not in request:
            connection.sendall(b"+OK\r\n")


def _refusal_from(monkeypatch: pytest.MonkeyPatch, host_port: int) -> str:
    monkeypatch.setattr(f"{__name__}.READY_TIMEOUT_SECONDS", 1.5)
    monkeypatch.setattr(f"{__name__}.READY_ATTEMPT_SECONDS", 0.5)
    monkeypatch.setattr(f"{__name__}.READY_POLL_SECONDS", 0.05)
    # Asserted first so a listener that never came up cannot make the refusal below pass for
    # the opposite reason.
    with socket.create_connection(("127.0.0.1", host_port), timeout=1):
        pass
    started = time.monotonic()
    with pytest.raises(AssertionError) as refusal:
        _wait_for_redis_ready(
            f"redis://{ADMIN_USERNAME}:{ADMIN_PASSWORD}@127.0.0.1:{host_port}/0"
        )
    elapsed = time.monotonic() - started
    # The deadline reported has to be the deadline enforced. Bounding only the loop leaves
    # each attempt on redis-py's own socket timeout -- 5s, a constant rather than a load
    # effect -- so a server that holds the connection open and answers nothing overruns this
    # budget by more than twice over. The margin is wide enough that a slow host cannot
    # produce it and narrow enough that an unbounded attempt cannot hide in it.
    assert elapsed < READY_TIMEOUT_SECONDS + 2.0, (
        f"the refusal took {elapsed:.1f}s while reporting a {READY_TIMEOUT_SECONDS}s "
        "deadline; each attempt has to be bounded, not only the loop"
    )
    message = str(refusal.value)
    assert "authenticated PING" in message
    # Scoped to the tail on purpose: asserting against the whole message would be satisfied
    # by the word in the template itself, whatever the probe actually learned.
    detail = message.split("last error: ", 1)[1]
    assert detail.split(":", 1)[1].strip(), "the deadline message names no cause"
    return message


def test_the_readiness_probe_refuses_a_port_that_accepts_and_drops(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The state the previous probe mistook for readiness, reproduced without docker.

    Without this guard, reducing the probe back to a TCP connect leaves every other test in
    this file passing.
    """
    with _fake_redis(_accept_and_drop) as host_port:
        _refusal_from(monkeypatch, host_port)


def test_the_readiness_probe_refuses_a_server_that_authenticates_but_never_answers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The other half, which a dropped connection cannot distinguish.

    An accept-and-drop listener kills the handshake, so it refuses a probe that merely
    connects *and* one that authenticates -- it cannot tell the two apart. This server
    completes `HELLO ... AUTH` and then answers nothing, so a probe that stops at a
    successful connection setup would call it ready.
    """
    with _fake_redis(_finish_the_handshake_then_go_quiet) as host_port:
        _refusal_from(monkeypatch, host_port)


def _wait_for_redis_ready(admin_url: str) -> None:
    """Wait until an authenticated command completes a round trip, not until the port opens.

    `docker run -p` publishes the host port from docker-proxy, which listens before
    `redis-server` inside the container has read its `aclfile`. A TCP connect therefore
    succeeds during a window in which no credential exists yet, and this fixture supplies
    the ACL file, which makes that window as wide as the server's startup. What was
    observed in that window is not a refusal but a dropped connection
    (`ConnectionError: Connection closed by server.`), so connecting -- and even
    authenticating -- is not enough evidence: a command has to come back.
    """
    asyncio.run(_await_redis_ready(admin_url))


async def _await_redis_ready(admin_url: str) -> None:
    deadline = time.monotonic() + READY_TIMEOUT_SECONDS
    last_error: BaseException | None = None
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        # A fresh client per attempt: a pool that saw the drop must not hand the same dead
        # connection to the test that follows.
        client = redis.from_url(admin_url, decode_responses=True)
        try:
            await asyncio.wait_for(
                client.ping(), timeout=min(READY_ATTEMPT_SECONDS, remaining)
            )
            return
        except Exception as exc:
            last_error = exc
        finally:
            # Closing a client that is being discarded must not become the failure. A slow
            # FIN raises redis-py's own TimeoutError out of aclose(), which would escape a
            # successful attempt and destroy the diagnostic on a failing one --
            # `redis_client._safe_aclose` swallows it in production for the same reason.
            try:
                await client.aclose()
            except Exception:
                pass
        await asyncio.sleep(min(READY_POLL_SECONDS, max(0.0, deadline - time.monotonic())))
    if last_error is None:
        # Reachable through the module constant, which tests already rebind: a budget that
        # leaves no room for one attempt would otherwise be reported as "NoneType: None".
        raise AssertionError(
            f"real Redis smoke container was never probed: READY_TIMEOUT_SECONDS is "
            f"{READY_TIMEOUT_SECONDS}, which leaves no time for an attempt"
        )
    # asyncio's TimeoutError carries no message, so the class alone would be the whole
    # diagnosis for the most likely failure.
    reason = str(last_error) or "no reply within the per-attempt bound"
    # Not !r: redis-py's RedisError.__repr__ returns "<error_type>:<ClassName>" and drops the
    # message, so repr() of the exact failure seen here would read "network:ConnectionError"
    # and lose "Connection closed by server." -- the one detail that names the cause.
    raise AssertionError(
        "real Redis smoke container did not answer an authenticated PING within "
        f"{READY_TIMEOUT_SECONDS}s; last error: {type(last_error).__name__}: {reason}"
    )
