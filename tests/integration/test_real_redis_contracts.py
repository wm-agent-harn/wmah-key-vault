from __future__ import annotations

import asyncio
import os
import shutil
import socket
import subprocess
import threading
import time
from collections.abc import Iterator
from pathlib import Path

import pytest
import redis.asyncio as redis

from tests.integration._fake_redis import runner_env
from wm_runtime_vault.bootstrap import RuntimeVaultRunnerError, prepare_runtime_vault_command
from wm_runtime_vault.models import RuntimeVaultNotFoundError
from wm_runtime_vault.store import RuntimeVaultStore

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
REDIS_IMAGE = os.environ.get("WM_RUNTIME_VAULT_TEST_REDIS_IMAGE", "redis:7.4-alpine")
ADMIN_USERNAME = "rv_admin"
ADMIN_PASSWORD = "rv_admin_local_pw"
GATEWAY_PASSWORD = "rv_gateway_local_pw"
BATCH_PASSWORD = "rv_batch_local_pw"
READY_TIMEOUT_SECONDS = 30.0
READY_POLL_SECONDS = 0.25


@pytest.fixture
def real_redis_urls(tmp_path: Path) -> Iterator[dict[str, str]]:
    if shutil.which("docker") is None:
        pytest.skip("docker is required for real Redis runtime-vault smoke tests")
    docker_info = subprocess.run(
        ["docker", "info"],
        capture_output=True,
        text=True,
        check=False,
    )
    if docker_info.returncode != 0:
        pytest.skip("docker daemon is unavailable for real Redis runtime-vault smoke tests")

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
        pytest.skip(f"failed to start Redis docker smoke container: {run_result.stderr.strip()}")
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
            ["docker", "rm", "-f", container_id],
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


def test_the_readiness_probe_refuses_a_port_that_accepts_and_drops(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The state the previous probe mistook for readiness, reproduced without docker.

    docker-proxy publishes the host port before redis-server has read its aclfile, and a
    client that connects inside that window gets the connection dropped. A listener that
    accepts and immediately closes is that state exactly. Without this guard, reducing the
    probe back to a TCP connect leaves every other test in this suite passing.
    """
    monkeypatch.setattr(f"{__name__}.READY_TIMEOUT_SECONDS", 1.0)
    monkeypatch.setattr(f"{__name__}.READY_POLL_SECONDS", 0.05)

    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(8)
    host_port = listener.getsockname()[1]

    def accept_and_drop() -> None:
        while True:
            try:
                connection, _ = listener.accept()
            except OSError:
                return
            connection.close()

    threading.Thread(target=accept_and_drop, daemon=True).start()
    try:
        # Assert the port really is connectable first: otherwise a bind that never came up
        # would make the refusal below pass for the opposite reason.
        with socket.create_connection(("127.0.0.1", host_port), timeout=1):
            pass
        with pytest.raises(AssertionError) as refusal:
            _wait_for_redis_ready(
                f"redis://{ADMIN_USERNAME}:{ADMIN_PASSWORD}@127.0.0.1:{host_port}/0"
            )
    finally:
        listener.close()

    message = str(refusal.value)
    assert "authenticated PING" in message
    # Scoped to the tail on purpose: asserting against the whole message would be satisfied
    # by the word in the template itself, whatever the probe actually learned.
    detail = message.split("last error: ", 1)[1]
    assert "Error" in detail
    assert detail.split("Error", 1)[1].strip(": ")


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
    while time.monotonic() < deadline:
        # A fresh client per attempt: a pool that saw the drop must not hand the same
        # dead connection to the test that follows.
        client = redis.from_url(admin_url, decode_responses=True)
        try:
            await client.ping()
            return
        except Exception as exc:
            last_error = exc
        finally:
            await client.aclose()
        await asyncio.sleep(READY_POLL_SECONDS)
    # Not !r: redis-py's RedisError.__repr__ returns "<error_type>:<ClassName>" and drops
    # the message, so repr() of the exact failure seen here would read "network:ConnectionError"
    # and lose "Connection closed by server." -- the one detail that names the cause.
    raise AssertionError(
        "real Redis smoke container did not answer an authenticated PING within "
        f"{READY_TIMEOUT_SECONDS}s; last error: "
        f"{type(last_error).__name__}: {last_error}"
    )
