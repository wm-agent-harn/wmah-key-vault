"""A failover under a running admin app, on two real Redis nodes (kv#69).

The app holds one Redis connection for its whole life. When the node it holds is demoted,
keyless reads keep succeeding there — and the audit event each one emits is refused by the
now read-only node and dropped, silently, because those emits are best-effort. Waiting for
a READONLY error would only notice at the next write or reveal. So the app asks ROLE on
every request and reselects through the candidate list when the answer is not "master".

The proof is where the audit events land: after the switch, an inventory read must be
recorded on the NEW master's stream.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("psycopg")

import redis.asyncio as redis  # noqa: E402

from tests.integration._admin_harness import (  # noqa: E402
    OPERATOR,
    STREAM_KEY,
    AdminClient,
    admin_config,
    container_ip,
    docker,
    install_dev_master_key,
    redis_urls_for,
    serve,
    start_redis_container,
)
from tests.integration._docker_lane import REQUIRE_REDIS_ENV, require_docker  # noqa: E402
from tests.integration.test_real_redis_contracts import _wait_for_redis_ready  # noqa: E402
from wm_runtime_vault.admin.app import create_app  # noqa: E402
from wm_runtime_vault.admin.config import API_PREFIX, DEV_KEY_ENV  # noqa: E402

PATH = "dev/wmah-demo/FAILOVER_TOKEN"
VALUE = "CANARY-failover"
SYNC_TIMEOUT_SECONDS = 30.0


@pytest.fixture
def two_nodes(tmp_path: Path) -> Iterator[dict[str, Any]]:
    require_docker(require_env=REQUIRE_REDIS_ENV, purpose="the admin failover test")
    first = start_redis_container(tmp_path / "first")
    second = None
    try:
        first_ip = container_ip(first)
        second = start_redis_container(tmp_path / "second", [f"replicaof {first_ip} 6379"])
        nodes = {
            "first": {"id": first, "ip": first_ip, "urls": redis_urls_for(first)},
            "second": {"id": second, "ip": container_ip(second), "urls": redis_urls_for(second)},
        }
        for node in nodes.values():
            _wait_for_redis_ready(node["urls"]["root"])
        yield nodes
    finally:
        for container_id in (first, second):
            if container_id is not None:
                docker("rm", "-f", "-v", container_id)


async def _root(node: dict[str, Any]) -> Any:
    return redis.from_url(node["urls"]["root"], decode_responses=True)


async def _xlen(node: dict[str, Any]) -> int:
    client = await _root(node)
    try:
        return await client.xlen(STREAM_KEY)
    finally:
        await client.aclose()


async def _wait_until_replica_holds_the_path(replica: dict[str, Any], key_prefix: str) -> None:
    client = await _root(replica)
    try:
        deadline = time.monotonic() + SYNC_TIMEOUT_SECONDS
        while not await client.sismember(f"{key_prefix}:runtime_vault:paths", PATH):
            assert time.monotonic() < deadline, "the replica never synced the seeded path"
            await asyncio.sleep(0.2)
    finally:
        await client.aclose()


async def _swap_roles(nodes: dict[str, Any]) -> None:
    """Promote `second`, demote `first` to its replica — the shape a failover leaves."""
    second = await _root(nodes["second"])
    first = await _root(nodes["first"])
    try:
        await second.execute_command("REPLICAOF", "NO", "ONE")
        await first.execute_command("REPLICAOF", nodes["second"]["ip"], "6379")
        assert (await first.role())[0] == "slave"
        assert (await second.role())[0] == "master"
    finally:
        await first.aclose()
        await second.aclose()


def test_a_demoted_node_is_left_for_the_new_master_before_a_request_is_served(
    two_nodes: dict[str, Any], monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    first, second = two_nodes["first"], two_nodes["second"]
    install_dev_master_key(tmp_path / "home", monkeypatch)
    config = admin_config(
        monkeypatch,
        redis_url=f"{first['urls']['admin']} {second['urls']['admin']}",
        **{DEV_KEY_ENV: "1"},
    )
    with serve(create_app(config)) as base_url:
        client = AdminClient(base_url).signed_in()
        seeded = client.post(f"{API_PREFIX}/secrets", json={"path": PATH, "value": VALUE, "activate": True})
        assert seeded.status_code == 200, seeded.text
        asyncio.run(_wait_until_replica_holds_the_path(second, config.key_prefix))
        # Before the switch the app is on `first`: its read is recorded there.
        before_first = asyncio.run(_xlen(first))
        assert client.get(f"{API_PREFIX}/inventory").status_code == 200
        assert asyncio.run(_xlen(first)) == before_first + 2  # one list + one inspect

        asyncio.run(_swap_roles(two_nodes))
        before_second = asyncio.run(_xlen(second))
        read = client.get(f"{API_PREFIX}/inventory")
        assert read.status_code == 200, read.text
        assert [s["path"] for s in read.json()["secrets"]] == [PATH]
        # Recorded on the new master. Served from the demoted node instead, the read would
        # have succeeded all the same while both of these events were refused and dropped.
        assert asyncio.run(_xlen(second)) == before_second + 2

        write = client.post(f"{API_PREFIX}/secrets", json={"path": PATH, "value": VALUE})
        assert write.status_code == 200, write.text
        assert write.json()["version"]

    async def recorded_on_second() -> list[dict[str, str]]:
        client_ = await _root(second)
        try:
            return [fields for _id, fields in await client_.xrange(STREAM_KEY)]
        finally:
            await client_.aclose()

    tail = asyncio.run(recorded_on_second())[before_second:]
    assert [e["operation"] for e in tail[:2]] == ["list", "inspect"]
    assert all(e["actor"] == OPERATOR and e["provenance"] == "admin_ui" for e in tail)
