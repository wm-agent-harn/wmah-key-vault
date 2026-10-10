from __future__ import annotations

import asyncio
import logging
from collections.abc import Mapping

import pytest

from tests.integration._fake_redis import FakeRedis, SharedRedisState, runner_env
from wm_runtime_vault import cli_admin, redis_client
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
    """Records probe attempts for single-candidate behavior."""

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


# --- single-URL defensive probe ----------------------------------------------


def test_single_url_master_returns_probed_client() -> None:
    client = _RecordingClient()

    async def scenario() -> None:
        result = await open_vault_redis_client(
            ["redis://only/0"], redis_client_factory=lambda _url: client
        )
        assert result is client

    asyncio.run(scenario())
    assert client.probe_calls == ["role"]
    assert client.closed is False


def test_single_url_as_bare_string_probes_master() -> None:
    client = _RecordingClient()

    async def scenario() -> None:
        result = await open_vault_redis_client(
            "redis://only/0", redis_client_factory=lambda _url: client
        )
        assert result is client

    asyncio.run(scenario())
    assert client.probe_calls == ["role"]


@pytest.mark.parametrize("role", ["slave", "replica"])
def test_single_url_confirmed_replica_fails_loud_and_closes(role: str) -> None:
    client = _ProbeClient(role)

    async def scenario() -> None:
        with pytest.raises(RuntimeVaultRedisMasterError, match="is a replica"):
            await open_vault_redis_client(
                "redis://only/0", redis_client_factory=lambda _url: client
            )

    asyncio.run(scenario())
    assert client.role_calls == 1
    assert client.closed is True


def test_single_url_probe_failure_warns_and_preserves_legacy_path(caplog) -> None:
    client = _ProbeClient("unknown", role_error=ConnectionError("secret context"))
    caplog.set_level(logging.WARNING, logger="wm_runtime_vault.audit")

    async def scenario() -> None:
        result = await open_vault_redis_client(
            "redis://user:pw@only/0", redis_client_factory=lambda _url: client
        )
        assert result is client

    asyncio.run(scenario())
    assert client.closed is False
    assert "runtime_vault_redis_single_probe_failure" in caplog.text
    assert "secret context" not in caplog.text
    assert "pw" not in caplog.text


def test_single_url_probe_timeout_warns_and_preserves_client(
    monkeypatch: pytest.MonkeyPatch, caplog
) -> None:
    class SlowProbeClient(_ProbeClient):
        async def role(self) -> list[object]:
            self.role_calls += 1
            await asyncio.sleep(0.05)
            return ["master", 0, []]

    client = SlowProbeClient("master")
    monkeypatch.setenv(redis_client.REDIS_PROBE_TIMEOUT_ENV, "0.001")
    caplog.set_level(logging.WARNING, logger="wm_runtime_vault.audit")

    async def scenario() -> None:
        result = await open_vault_redis_client(
            "redis://user:timeout-secret@only/0",
            redis_client_factory=lambda _url: client,
        )
        assert result is client

    asyncio.run(scenario())
    assert client.role_calls == 1
    assert client.closed is False
    assert "runtime_vault_redis_single_probe_failure" in caplog.text
    assert "timeout-secret" not in caplog.text
    assert "TimeoutError" not in caplog.text


def test_single_url_unknown_role_warns_and_continues(caplog) -> None:
    client = _ProbeClient("sentinel")
    caplog.set_level(logging.WARNING, logger="wm_runtime_vault.audit")

    async def scenario() -> None:
        result = await open_vault_redis_client(
            "redis://only/0", redis_client_factory=lambda _url: client
        )
        assert result is client

    asyncio.run(scenario())
    assert client.closed is False
    assert "runtime_vault_redis_single_role_unknown" in caplog.text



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


@pytest.mark.parametrize(
    "url",
    [
        # An unencoded '/', '?' or '#' in the password ends the authority there: the rest
        # of the password and the host spill after it, and the front parses as host:port.
        "redis://user:9/tail-s3cr3t@node-a:6379/13",
        "redis://user:9?tail-s3cr3t@node-a:6379/13",
        "redis://user:9#tail-s3cr3t@node-a:6379/13",
        # Here the front is not a port: the ValueError naming it would quote the password.
        "redis://:s3cr3t/tail@node-a:6379/13",
        "redis://user:s3cr3t/tail@node-a:6379/13",
    ],
)
def test_mask_redis_url_withholds_a_url_whose_password_spilled_out_of_the_authority(
    url: str,
) -> None:
    assert mask_redis_url(url) == "<redis-candidate>"


# --- duplicate candidate handling (operator-typo footgun) ---------------------


def test_coerce_candidate_urls_dedupes_preserving_order() -> None:
    assert redis_client._coerce_candidate_urls(
        ["redis://b/0", "redis://a/0", "redis://b/0", "  ", "redis://a/0"]
    ) == ["redis://b/0", "redis://a/0"]


def test_duplicate_master_url_collapses_to_single_and_probes_once() -> None:
    master = _ProbeClient("master")

    async def scenario() -> None:
        result = await open_vault_redis_client(
            ["redis://a/0", "redis://a/0"],
            redis_client_factory=lambda _url: master,
        )
        assert result is master

    asyncio.run(scenario())
    # De-duplicated to one candidate: no false split-brain, but the single-candidate
    # replica guard still probes it once.
    assert master.role_calls == 1
    assert master.closed is False


def test_duplicate_url_with_distinct_candidate_still_selects_master() -> None:
    master = _ProbeClient("master")
    replica = _ProbeClient("slave")
    clients = {"redis://master/0": master, "redis://replica/0": replica}

    async def scenario() -> None:
        result = await open_vault_redis_client(
            ["redis://master/0", "redis://replica/0", "redis://master/0"],
            redis_client_factory=_factory(clients),
        )
        assert result is master

    asyncio.run(scenario())
    assert master.role_calls == 1  # probed once despite being listed twice
    assert replica.closed is True


# --- probe timeout override hardening -----------------------------------------


def test_probe_timeout_default_when_unset(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(redis_client.REDIS_PROBE_TIMEOUT_ENV, raising=False)
    assert redis_client._probe_timeout_seconds() == redis_client.DEFAULT_REDIS_PROBE_TIMEOUT_SECONDS


def test_probe_timeout_valid_override(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(redis_client.REDIS_PROBE_TIMEOUT_ENV, "5")
    assert redis_client._probe_timeout_seconds() == 5.0


def test_probe_timeout_blank_env_is_silent_default(
    monkeypatch: pytest.MonkeyPatch, caplog
) -> None:
    caplog.set_level(logging.WARNING, logger="wm_runtime_vault.audit")
    monkeypatch.setenv(redis_client.REDIS_PROBE_TIMEOUT_ENV, "   ")
    assert redis_client._probe_timeout_seconds() == redis_client.DEFAULT_REDIS_PROBE_TIMEOUT_SECONDS
    assert not [r for r in caplog.records if "probe_timeout" in str(r.msg)]


@pytest.mark.parametrize("raw", ["inf", "-inf", "nan", "abc", "0", "-1"])
def test_probe_timeout_rejects_invalid_and_warns(
    monkeypatch: pytest.MonkeyPatch, caplog, raw: str
) -> None:
    caplog.set_level(logging.WARNING, logger="wm_runtime_vault.audit")
    monkeypatch.setenv(redis_client.REDIS_PROBE_TIMEOUT_ENV, raw)
    assert redis_client._probe_timeout_seconds() == redis_client.DEFAULT_REDIS_PROBE_TIMEOUT_SECONDS
    records = [r for r in caplog.records if r.msg == "runtime_vault_redis_probe_timeout_invalid"]
    assert records, f"expected a warning for {raw!r}"
    assert records[-1].runtime_vault_env_var == redis_client.REDIS_PROBE_TIMEOUT_ENV
    assert records[-1].runtime_vault_rejected_value == raw


def test_probe_timeout_clamps_absurd_value_and_warns(
    monkeypatch: pytest.MonkeyPatch, caplog
) -> None:
    caplog.set_level(logging.WARNING, logger="wm_runtime_vault.audit")
    monkeypatch.setenv(redis_client.REDIS_PROBE_TIMEOUT_ENV, "3600")
    assert redis_client._probe_timeout_seconds() == redis_client.MAX_REDIS_PROBE_TIMEOUT_SECONDS
    records = [r for r in caplog.records if r.msg == "runtime_vault_redis_probe_timeout_clamped"]
    assert records
    assert records[-1].runtime_vault_env_var == redis_client.REDIS_PROBE_TIMEOUT_ENV
    assert records[-1].runtime_vault_effective_seconds == redis_client.MAX_REDIS_PROBE_TIMEOUT_SECONDS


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


def test_cli_admin_env_fallback_selects_master_among_candidates(
    monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    state = SharedRedisState()
    replica = FakeRedis(state, role="slave")
    master = FakeRedis(state, role="master")
    clients = {"redis://replica/0": replica, "redis://master/0": master}
    monkeypatch.setattr(cli_admin.redis, "from_url", lambda url, **_kwargs: clients[url])
    monkeypatch.setattr(cli_admin, "load_master_key", lambda **_kwargs: RAW_MASTER_KEY)
    monkeypatch.setenv("WM_SECRET_VALUE", SECRET_VALUE)
    monkeypatch.setenv(
        "WM_RUNTIME_VAULT_REDIS_URL", "redis://replica/0 redis://master/0"
    )

    cli_admin.main(
        [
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
            "rv_probe_admin_env_v1",
        ]
    )
    capsys.readouterr()

    # env-supplied candidates go through the same probe: master selected, replica closed.
    assert ("acl_whoami", master.username) in master.command_log
    assert ("acl_whoami", replica.username) not in replica.command_log
    assert ("role", "slave") in replica.command_log
    assert replica.closed is True
