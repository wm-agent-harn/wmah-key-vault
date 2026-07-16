from __future__ import annotations

import asyncio
import logging
from collections.abc import Mapping

import pytest

from tests.integration._fake_redis import FakeRedis, SharedRedisState, runner_env
from wm_runtime_vault import cli_admin
from wm_runtime_vault.bootstrap import RuntimeVaultRunnerError, prepare_runtime_vault_command
from wm_runtime_vault.redis_client import (
    RuntimeVaultRedisMasterError,
    mask_redis_url,
    open_vault_redis_client,
)
from wm_runtime_vault.store import RuntimeVaultStore

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
SECRET_PATH = "prod/wm-lag/DATABASE_URL"
SECRET_VALUE = "postgres://user:pass@db/v1"


class _ProbeClient:
    """Minimal async Redis stand-in exposing ROLE and close, recording probes."""

    def __init__(self, role: str, *, role_error: BaseException | None = None) -> None:
        self._role = role
        self._role_error = role_error
        self.role_calls = 0
        self.closed = False

    async def role(self) -> list[object]:
        self.role_calls += 1
        if self._role_error is not None:
            raise self._role_error
        return [self._role, 0, []]

    async def aclose(self) -> None:
        self.closed = True


class _InfoOnlyClient:
    """Async Redis stand-in without ROLE — forces the INFO replication fallback."""

    def __init__(self, role: str) -> None:
        self._role = role
        self.info_calls = 0
        self.closed = False

    async def info(self, section: str | None = None) -> dict[str, str]:
        self.info_calls += 1
        return {"role": self._role, "section": section or ""}

    async def aclose(self) -> None:
        self.closed = True


class _RecordingClient:
    """Records any probe attempt so single-URL no-probe behavior is verifiable."""

    def __init__(self) -> None:
        self.probe_calls: list[str] = []
        self.closed = False

    async def role(self) -> list[object]:
        self.probe_calls.append("role")
        return ["master", 0, []]

    async def info(self, section: str | None = None) -> dict[str, str]:
        self.probe_calls.append("info")
        return {"role": "master"}

    async def aclose(self) -> None:
        self.closed = True


def _factory(clients: Mapping[str, object]):
    return lambda url: clients[url]


# --- single-URL legacy path (backward-compat hard requirement) ----------------


def test_single_url_returns_client_without_probing() -> None:
    client = _RecordingClient()

    async def scenario() -> None:
        result = await open_vault_redis_client(
            ["redis://only/0"], redis_client_factory=lambda _url: client
        )
        assert result is client

    asyncio.run(scenario())
    assert client.probe_calls == []
    assert client.closed is False


def test_single_url_as_bare_string_returns_client_without_probing() -> None:
    client = _RecordingClient()

    async def scenario() -> None:
        result = await open_vault_redis_client(
            "redis://only/0", redis_client_factory=lambda _url: client
        )
        assert result is client

    asyncio.run(scenario())
    assert client.probe_calls == []


# --- multi-URL master selection ----------------------------------------------


def test_two_candidates_selects_master_when_listed_first() -> None:
    master = _ProbeClient("master")
    replica = _ProbeClient("slave")
    clients = {"redis://a/0": master, "redis://b/0": replica}

    async def scenario() -> None:
        result = await open_vault_redis_client(
            ["redis://a/0", "redis://b/0"], redis_client_factory=_factory(clients)
        )
        assert result is master

    asyncio.run(scenario())
    assert master.role_calls == 1
    assert replica.role_calls == 1
    assert master.closed is False
    assert replica.closed is True


def test_two_candidates_selects_master_when_listed_second() -> None:
    replica = _ProbeClient("slave")
    master = _ProbeClient("master")
    clients = {"redis://a/0": replica, "redis://b/0": master}

    async def scenario() -> None:
        result = await open_vault_redis_client(
            ["redis://a/0", "redis://b/0"], redis_client_factory=_factory(clients)
        )
        assert result is master

    asyncio.run(scenario())
    assert master.closed is False
    assert replica.closed is True


def test_info_replication_fallback_selects_master_when_role_absent() -> None:
    replica = _InfoOnlyClient("slave")
    master = _InfoOnlyClient("master")
    clients = {"redis://a/0": replica, "redis://b/0": master}

    async def scenario() -> None:
        result = await open_vault_redis_client(
            ["redis://a/0", "redis://b/0"], redis_client_factory=_factory(clients)
        )
        assert result is master

    asyncio.run(scenario())
    assert replica.info_calls == 1
    assert master.info_calls == 1
    assert replica.closed is True
    assert master.closed is False


# --- fail-closed behavior -----------------------------------------------------


def test_all_replicas_fail_closed() -> None:
    a = _ProbeClient("slave")
    b = _ProbeClient("slave")
    clients = {"redis://a/0": a, "redis://b/0": b}

    async def scenario() -> None:
        with pytest.raises(RuntimeVaultRedisMasterError, match="no Redis master found"):
            await open_vault_redis_client(
                ["redis://a/0", "redis://b/0"], redis_client_factory=_factory(clients)
            )

    asyncio.run(scenario())
    assert a.closed is True
    assert b.closed is True


def test_split_brain_fails_closed_and_closes_all_candidates() -> None:
    a = _ProbeClient("master")
    b = _ProbeClient("master")
    clients = {"redis://a/0": a, "redis://b/0": b}

    async def scenario() -> None:
        with pytest.raises(
            RuntimeVaultRedisMasterError, match="multiple Redis masters found"
        ):
            await open_vault_redis_client(
                ["redis://a/0", "redis://b/0"], redis_client_factory=_factory(clients)
            )

    asyncio.run(scenario())
    assert a.closed is True
    assert b.closed is True


def test_never_falls_back_to_replica_when_only_replicas_reachable() -> None:
    unreachable = _ProbeClient("unknown", role_error=ConnectionError("down"))
    replica = _ProbeClient("slave")
    clients = {"redis://a/0": unreachable, "redis://b/0": replica}

    async def scenario() -> None:
        with pytest.raises(RuntimeVaultRedisMasterError, match="no Redis master found"):
            await open_vault_redis_client(
                ["redis://a/0", "redis://b/0"], redis_client_factory=_factory(clients)
            )

    asyncio.run(scenario())
    assert unreachable.closed is True
    assert replica.closed is True


# --- unreachable candidate tolerated when a master exists ---------------------


def test_unreachable_candidate_tolerated_when_other_is_master() -> None:
    unreachable = _ProbeClient("unknown", role_error=ConnectionError("down"))
    master = _ProbeClient("master")
    clients = {"redis://a/0": unreachable, "redis://b/0": master}

    async def scenario() -> None:
        result = await open_vault_redis_client(
            ["redis://a/0", "redis://b/0"], redis_client_factory=_factory(clients)
        )
        assert result is master

    asyncio.run(scenario())
    assert unreachable.closed is True
    assert master.closed is False


def test_factory_error_candidate_tolerated_when_other_is_master() -> None:
    master = _ProbeClient("master")

    def factory(url: str) -> object:
        if url == "redis://bad/0":
            raise ConnectionError("refused")
        return master

    async def scenario() -> None:
        result = await open_vault_redis_client(
            ["redis://bad/0", "redis://good/0"], redis_client_factory=factory
        )
        assert result is master

    asyncio.run(scenario())
    assert master.closed is False


# --- no credential leakage ----------------------------------------------------


def test_probe_failure_never_leaks_credentials(caplog) -> None:
    caplog.set_level(logging.WARNING, logger="wm_runtime_vault.audit")
    a = _ProbeClient("slave")
    b = _ProbeClient("slave")
    clients = {
        "redis://user:s3cr3tpw@node-a:6379/13": a,
        "redis://user:s3cr3tpw@node-b:6379/13": b,
    }

    async def scenario() -> str:
        with pytest.raises(RuntimeVaultRedisMasterError) as excinfo:
            await open_vault_redis_client(
                list(clients), redis_client_factory=_factory(clients)
            )
        return str(excinfo.value)

    message = asyncio.run(scenario())
    assert "s3cr3tpw" not in message
    assert "s3cr3tpw" not in caplog.text
    # host/port stay visible for diagnosis; credentials are masked.
    assert "node-a" in message
    assert "***@node-a:6379" in message


def test_mask_redis_url_strips_credentials() -> None:
    assert (
        mask_redis_url("redis://user:pw@node-a:6379/13") == "redis://***@node-a:6379/13"
    )
    assert mask_redis_url("redis://node-a:6379/13") == "redis://node-a:6379/13"
    assert mask_redis_url("rediss://:pw@host/0") == "rediss://***@host/0"
    assert mask_redis_url("not a url") == "<redis-candidate>"


# --- bootstrap integration (wm-secret-run path) -------------------------------


def _seed_secret(state: SharedRedisState) -> None:
    async def seed() -> None:
        store = RuntimeVaultStore(FakeRedis(state), key_prefix="lag", master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path=SECRET_PATH,
            value=SECRET_VALUE,
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_probe_v1",
            activate=True,
        )

    asyncio.run(seed())


def test_prepare_runtime_vault_command_selects_master_among_candidates(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    state = SharedRedisState()
    _seed_secret(state)
    replica = FakeRedis(state, role="slave")
    master = FakeRedis(state, role="master")
    clients = {"redis://replica/0": replica, "redis://master/0": master}
    manifest = tmp_path / "runtime-vault.yaml"
    manifest.write_text("DATABASE_URL:\n  path: prod/wm-lag/DATABASE_URL\n", encoding="utf-8")
    monkeypatch.setattr("wm_runtime_vault.bootstrap.load_master_key", lambda **_kwargs: RAW_MASTER_KEY)

    async def scenario() -> None:
        prepared = await prepare_runtime_vault_command(
            redis_url=["redis://replica/0", "redis://master/0"],
            redis_key_prefix="lag",
            manifest_path=str(manifest),
            argv=["python3", "-c", "print('ok')"],
            master_key_fd=3,
            base_env=runner_env(),
            redis_client_factory=_factory(clients),
        )
        assert prepared.env["DATABASE_URL"] == SECRET_VALUE

    asyncio.run(scenario())
    # provenance verification + resolution ran against the master, never the replica.
    assert ("acl_whoami", master.username) in master.command_log
    assert ("acl_whoami", replica.username) not in replica.command_log
    assert ("role", "slave") in replica.command_log
    assert replica.closed is True


def test_prepare_runtime_vault_command_fails_closed_when_no_master(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    state = SharedRedisState()
    replica_a = FakeRedis(state, role="slave")
    replica_b = FakeRedis(state, role="slave")
    clients = {"redis://a/0": replica_a, "redis://b/0": replica_b}
    manifest = tmp_path / "runtime-vault.yaml"
    manifest.write_text("DATABASE_URL:\n  path: prod/wm-lag/DATABASE_URL\n", encoding="utf-8")
    monkeypatch.setattr("wm_runtime_vault.bootstrap.load_master_key", lambda **_kwargs: RAW_MASTER_KEY)

    async def scenario() -> None:
        with pytest.raises(RuntimeVaultRunnerError, match="no Redis master found"):
            await prepare_runtime_vault_command(
                redis_url=["redis://a/0", "redis://b/0"],
                redis_key_prefix="lag",
                manifest_path=str(manifest),
                argv=["python3", "-c", "print('ok')"],
                master_key_fd=3,
                base_env=runner_env(),
                redis_client_factory=_factory(clients),
            )

    asyncio.run(scenario())
    assert replica_a.closed is True
    assert replica_b.closed is True


# --- admin CLI integration (wm-secret path) -----------------------------------


def test_cli_admin_selects_master_among_candidates(
    monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    state = SharedRedisState()
    replica = FakeRedis(state, role="slave")
    master = FakeRedis(state, role="master")
    clients = {"redis://replica/0": replica, "redis://master/0": master}
    monkeypatch.setattr(cli_admin.redis, "from_url", lambda url, **_kwargs: clients[url])
    monkeypatch.setattr(cli_admin, "load_master_key", lambda **_kwargs: RAW_MASTER_KEY)
    monkeypatch.setenv("WM_SECRET_VALUE", SECRET_VALUE)

    cli_admin.main(
        [
            "--redis-url",
            "redis://replica/0",
            "--redis-url",
            "redis://master/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "write",
            SECRET_PATH,
            "--value-env",
            "WM_SECRET_VALUE",
            "--activate",
            "--version",
            "rv_probe_admin_v1",
        ]
    )
    capsys.readouterr()

    # the write (and its actor whoami) ran against the master, not the replica.
    assert ("acl_whoami", master.username) in master.command_log
    assert ("acl_whoami", replica.username) not in replica.command_log
    assert ("role", "slave") in replica.command_log
    assert replica.closed is True
