from __future__ import annotations

import json
import logging

import pytest

from tests.integration._fake_redis import FakeRedis
from wm_runtime_vault import cli_admin

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
SECRET_PATH = "prod/wm-lag/DATABASE_URL"
SECOND_SECRET_PATH = "prod/wm-lag/API_TOKEN"


@pytest.fixture
def fake_redis(monkeypatch: pytest.MonkeyPatch) -> FakeRedis:
    redis_client = FakeRedis()
    monkeypatch.setattr(cli_admin.redis, "from_url", lambda *_args, **_kwargs: redis_client)
    monkeypatch.setattr(cli_admin, "load_master_key", lambda **_kwargs: RAW_MASTER_KEY)
    return redis_client


def test_cli_get_list_delete_round_trip_emits_audit_events(
    fake_redis: FakeRedis,
    monkeypatch: pytest.MonkeyPatch,
    capsys,
    caplog,
) -> None:
    caplog.set_level(logging.INFO, logger="wm_runtime_vault.audit")
    monkeypatch.setenv("WM_SECRET_VALUE", "postgres://user:pass@db/v1")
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
            "--activate",
            "--version",
            "rv_20260703_v1",
        ]
    )
    capsys.readouterr()

    monkeypatch.setenv("WM_API_TOKEN", "api-token-v1")
    cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "write",
            SECOND_SECRET_PATH,
            "--value-env",
            "WM_API_TOKEN",
            "--version",
            "rv_20260703_api_v1",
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
            "get",
            SECRET_PATH,
        ]
    )
    get_payload = json.loads(capsys.readouterr().out)
    assert get_payload["value"] == "postgres://user:pass@db/v1"

    cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "list",
            "prod/wm-lag",
        ]
    )
    list_payload = json.loads(capsys.readouterr().out)
    assert list_payload == {
        "prefix": "prod/wm-lag",
        "paths": [SECOND_SECRET_PATH, SECRET_PATH],
    }

    cli_admin.main(
        [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "delete",
            SECRET_PATH,
        ]
    )
    delete_payload = json.loads(capsys.readouterr().out)
    assert delete_payload["path"] == SECRET_PATH
    assert delete_payload["deleted_versions"] == ["rv_20260703_v1"]
    assert delete_payload["active_version"] == "rv_20260703_v1"

    events = [record.msg for record in caplog.records]
    assert events.count("runtime_vault_read_access") >= 2
    assert "runtime_vault_secret_delete" in events
