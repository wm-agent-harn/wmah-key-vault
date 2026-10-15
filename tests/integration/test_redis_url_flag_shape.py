"""A --redis-url flag (or a direct caller) gets the shape check the env variable gets (kv#79).

redis_urls_from_env refuses a malformed WM_RUNTIME_VAULT_REDIS_URL candidate (#78), but a
flag never reaches it: an explicit --redis-url takes precedence and the variable is not read.
So `wmah-secret --redis-url '<a>/13,<b>/13' list` exited 0 on DB 0 of host a. The check now
sits in open_vault_redis_client, the one seam both CLIs and the admin app connect through, and
it refuses before a single client is built — which is what the factory counters below measure.
"""

from __future__ import annotations

import asyncio
import json

import pytest

from tests.integration._fake_redis import FakeRedis, SharedRedisState, runner_env
from wm_runtime_vault import cli_admin, cli_run, redis_client
from wm_runtime_vault.redis_client import (
    REDIS_URL_ENV,
    RuntimeVaultRedisUrlError,
    open_vault_redis_client,
)

PASSWORD = "CANARY-redis-flag-pw"
# The front of a password with an unencoded space: alone it reads as a valid port.
PASSWORD_FRONT = "48213"

MALFORMED = [
    # The sink's comma-joined candidate list given as one flag, with and without a db.
    ([f"redis://etl:{PASSWORD}@a:6379/13,redis://etl:{PASSWORD}@b:6379/13"], 1),
    ([f"redis://etl:{PASSWORD}@a:6379,redis://etl:{PASSWORD}@b:6379"], 1),
    ([f"rediss://etl:{PASSWORD}@a:6379/13,rediss://etl:{PASSWORD}@b:6379/13"], 1),
    # The whitespace-separated env value given as one flag: nothing splits a flag.
    ([f"redis://etl:{PASSWORD}@a:6379/13 redis://etl:{PASSWORD}@b:6379/13"], 1),
    ([f"etl:{PASSWORD}@a:6379/13"], 1),
    ([f"redis://etl:{PASSWORD}@a:port/13"], 1),
    # Position is the one given: the second flag, after a well-formed first.
    ([f"redis://etl:{PASSWORD}@a:6379/13", f"redis://etl:{PASSWORD}@a:6379/13,redis://b/13"], 2),
]

WELL_FORMED = [
    # A comma in the password, raw in userinfo or percent-encoded, is not a joined pair.
    [f"redis://etl:pa,ss{PASSWORD}@a:6379/13"],
    [f"redis://etl:pa%2Css{PASSWORD}@a:6379/13"],
    # Unlike the env value, a flag is never split, so an unencoded space stays in the password.
    [f"redis://etl:{PASSWORD_FRONT} {PASSWORD}@a:6379/13"],
    [f"rediss://etl:{PASSWORD}@a:6380/13"],
    ["redis://[::1]:6379/13"],
    # No db at all is not this check's call, as on the env path.
    [f"redis://etl:{PASSWORD}@a:6379"],
    ["unix:///run/redis/redis.sock?db=13"],
]


class _CountingFactory:
    """Hands out one master FakeRedis per URL and records every URL it was asked for."""

    def __init__(self) -> None:
        self.state = SharedRedisState()
        self.urls: list[str] = []

    def __call__(self, url: str, **_kwargs: object) -> FakeRedis:
        self.urls.append(url)
        return FakeRedis(self.state, role="master")


def _assert_names_only_the_position(message: str, position: int) -> None:
    assert f"candidate #{position} is not a well-formed redis:// URL" in message, message
    for fragment in (PASSWORD, PASSWORD_FRONT, "etl", "6379"):
        assert fragment not in message, f"the refusal quotes {fragment!r}"


@pytest.mark.parametrize(("urls", "position"), MALFORMED)
def test_open_vault_redis_client_refuses_a_malformed_candidate_before_building_a_client(
    urls: list[str], position: int
) -> None:
    factory = _CountingFactory()

    async def scenario() -> None:
        await open_vault_redis_client(urls, redis_client_factory=factory)

    with pytest.raises(RuntimeVaultRedisUrlError) as excinfo:
        asyncio.run(scenario())
    _assert_names_only_the_position(str(excinfo.value), position)
    assert factory.urls == []


@pytest.mark.parametrize("urls", WELL_FORMED)
def test_open_vault_redis_client_passes_a_well_formed_candidate_as_given(urls: list[str]) -> None:
    factory = _CountingFactory()

    async def scenario() -> None:
        client = await open_vault_redis_client(urls, redis_client_factory=factory)
        assert client.role_name == "master"

    asyncio.run(scenario())
    assert factory.urls == urls


def test_two_well_formed_flags_still_reach_master_selection() -> None:
    urls = [f"redis://etl:pa,ss{PASSWORD}@a:6379/13", f"redis://etl:pa,ss{PASSWORD}@b:6379/13"]
    clients = {urls[0]: FakeRedis(role="slave"), urls[1]: FakeRedis(role="master")}

    async def scenario() -> None:
        assert await open_vault_redis_client(urls, redis_client_factory=clients.__getitem__) is (
            clients[urls[1]]
        )

    asyncio.run(scenario())
    assert clients[urls[0]].closed is True


# --- wmah-secret ----------------------------------------------------------------


def _wmah_secret_list(urls: list[str]) -> list[str]:
    argv: list[str] = []
    for url in urls:
        argv += ["--redis-url", url]
    return [*argv, "--redis-key-prefix", "lag", "list", "prod"]


@pytest.mark.parametrize(("urls", "position"), MALFORMED)
def test_wmah_secret_refuses_a_malformed_flag_before_connecting(
    monkeypatch: pytest.MonkeyPatch, urls: list[str], position: int
) -> None:
    factory = _CountingFactory()
    monkeypatch.setattr(cli_admin.redis, "from_url", factory)
    # A well-formed variable is not read in its place: the flag takes precedence, refused or not.
    monkeypatch.setenv(REDIS_URL_ENV, "redis://env-host:6379/13")

    with pytest.raises(SystemExit) as excinfo:
        cli_admin.main(_wmah_secret_list(urls))
    assert isinstance(excinfo.value.code, str), "a str code exits 1; None or 0 would exit 0"
    _assert_names_only_the_position(excinfo.value.code, position)
    assert factory.urls == []


@pytest.mark.parametrize("urls", WELL_FORMED)
def test_wmah_secret_connects_with_a_well_formed_flag(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], urls: list[str]
) -> None:
    factory = _CountingFactory()
    monkeypatch.setattr(cli_admin.redis, "from_url", factory)

    assert cli_admin.main(_wmah_secret_list(urls)) == 0
    assert json.loads(capsys.readouterr().out) == {"paths": [], "prefix": "prod"}
    assert factory.urls == urls


# --- wmah-secret-run --------------------------------------------------------------


def test_wmah_secret_run_refuses_a_comma_joined_flag_before_connecting(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The runner's own identity is in place, so the URL is the only thing wrong with this run.
    for name, value in runner_env().items():
        monkeypatch.setenv(name, value)
    factory = _CountingFactory()
    monkeypatch.setattr(redis_client.redis, "from_url", factory)
    urls, position = MALFORMED[0]

    with pytest.raises(SystemExit) as excinfo:
        cli_run.main(
            [
                "--redis-url",
                urls[0],
                "--redis-key-prefix",
                "lag",
                "--manifest",
                "runtime-vault.yaml",
                "--master-key-fd",
                "3",
                "--",
                "true",
            ]
        )
    assert isinstance(excinfo.value.code, str)
    # The runner exits with the shape check's own words, as it does for the env variable,
    # not with the fixed text it keeps for a client that fails to build.
    _assert_names_only_the_position(excinfo.value.code, position)
    assert isinstance(excinfo.value.__cause__.__cause__, RuntimeVaultRedisUrlError)
    assert factory.urls == []
