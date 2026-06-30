from __future__ import annotations

import io
import json
import sys

import pytest

from tests.integration._fake_redis import FakeRedis
from wm_runtime_vault import cli_admin


RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
SECRET_PATH = "prod/wm-lag/DATABASE_URL"


@pytest.fixture
def fake_redis(monkeypatch: pytest.MonkeyPatch) -> FakeRedis:
    redis_client = FakeRedis()
    monkeypatch.setattr(cli_admin.redis, "from_url", lambda *_args, **_kwargs: redis_client)
    monkeypatch.setattr(cli_admin, "load_master_key", lambda **_kwargs: RAW_MASTER_KEY)
    return redis_client



def test_write_from_env_outputs_redacted_metadata(fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    monkeypatch.setenv("WM_SECRET_VALUE", "postgres://user:pass@db/v1")

    exit_code = cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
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
            "rv_20260627_v1",
        ]
    )

    assert exit_code == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["path"] == SECRET_PATH
    assert payload["secret_version"]["version"] == "rv_20260627_v1"
    assert payload["secret_version"]["is_active"] is True
    assert "postgres://user:pass@db/v1" not in json.dumps(payload)



def test_write_from_stdin_and_inspect_stays_redacted(fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    monkeypatch.setattr(sys, "stdin", io.StringIO("postgres://user:pass@db/v2"))

    cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "write",
            SECRET_PATH,
            "--value-stdin",
            "--version",
            "rv_20260627_v2",
        ]
    )
    capsys.readouterr()

    cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "inspect",
            SECRET_PATH,
        ]
    )
    payload = json.loads(capsys.readouterr().out)
    assert payload["path"] == SECRET_PATH
    assert payload["versions"][0]["version"] == "rv_20260627_v2"
    assert payload["activation"] is None
    assert "value" not in json.dumps(payload)



def test_activate_requires_existing_version(fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    monkeypatch.setenv("WM_SECRET_VALUE", "postgres://user:pass@db/v3")
    cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "write",
            SECRET_PATH,
            "--value-env",
            "WM_SECRET_VALUE",
            "--version",
            "rv_20260627_v3",
        ]
    )
    capsys.readouterr()

    cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "activate",
            SECRET_PATH,
            "--version",
            "rv_20260627_v3",
        ]
    )
    payload = json.loads(capsys.readouterr().out)
    assert payload["activation"]["version"] == "rv_20260627_v3"


def test_activate_rejects_unknown_version(fake_redis: FakeRedis) -> None:
    with pytest.raises(SystemExit) as excinfo:
        cli_admin.main(
            [
                "--redis-url",
                "redis://example/0",
                "--redis-key-prefix",
                "lag",
                "--master-key-fd",
                "3",
                "activate",
                SECRET_PATH,
                "--version",
                "rv_missing",
            ]
        )
    assert "runtime vault secret not found" in str(excinfo.value)



def test_write_rejects_missing_env_value(fake_redis: FakeRedis) -> None:
    with pytest.raises(SystemExit) as excinfo:
        cli_admin.main(
            [
                "--redis-url",
                "redis://example/0",
                "--redis-key-prefix",
                "lag",
                "--master-key-fd",
                "3",
                "write",
                SECRET_PATH,
                "--value-env",
                "WM_SECRET_VALUE_MISSING",
            ]
        )
    assert "WM_SECRET_VALUE_MISSING" in str(excinfo.value)



def test_parser_rejects_raw_value_literal_flag(fake_redis: FakeRedis) -> None:
    with pytest.raises(SystemExit) as excinfo:
        cli_admin.main(
            [
                "--redis-url",
                "redis://example/0",
                "--redis-key-prefix",
                "lag",
                "--master-key-fd",
                "3",
                "write",
                SECRET_PATH,
                "--value",
                "literal-secret",
            ]
        )
    assert excinfo.value.code == 2
