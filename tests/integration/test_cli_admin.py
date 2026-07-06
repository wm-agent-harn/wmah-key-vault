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


_ADMIN_ARGS = [
    "--redis-url",
    "redis://example/0",
    "--redis-key-prefix",
    "lag",
    "--master-key-fd",
    "3",
]


def _audit_actor(caplog, event: str) -> str:
    records = [record for record in caplog.records if record.msg == event]
    assert records, f"expected a {event} audit event"
    actor = getattr(records[-1], "runtime_vault_actor", None)
    assert actor, f"expected runtime_vault_actor on {event} audit event"
    return actor


def test_write_with_activate_records_actor_and_activated_by(
    fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, capsys, caplog
) -> None:
    caplog.set_level(logging.INFO, logger="wm_runtime_vault.audit")
    monkeypatch.setenv("WM_SECRET_VALUE", "postgres://user:pass@db/v1")
    cli_admin.main(
        [
            *_ADMIN_ARGS,
            "write",
            SECRET_PATH,
            "--value-env",
            "WM_SECRET_VALUE",
            "--activate",
            "--version",
            "rv_20260706_v1",
        ]
    )
    capsys.readouterr()

    assert _audit_actor(caplog, "runtime_vault_secret_write") == fake_redis.username
    assert _audit_actor(caplog, "runtime_vault_secret_activate") == fake_redis.username

    cli_admin.main([*_ADMIN_ARGS, "inspect", SECRET_PATH])
    inspect_payload = json.loads(capsys.readouterr().out)
    assert inspect_payload["activation"]["activated_by"] == fake_redis.username
    assert inspect_payload["versions"][0]["activated_by"] == fake_redis.username


def test_standalone_activate_records_actor_and_activated_by(
    fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, capsys, caplog
) -> None:
    caplog.set_level(logging.INFO, logger="wm_runtime_vault.audit")
    monkeypatch.setenv("WM_SECRET_VALUE", "postgres://user:pass@db/v1")
    cli_admin.main(
        [
            *_ADMIN_ARGS,
            "write",
            SECRET_PATH,
            "--value-env",
            "WM_SECRET_VALUE",
            "--version",
            "rv_20260706_v1",
        ]
    )
    capsys.readouterr()
    caplog.clear()

    cli_admin.main([*_ADMIN_ARGS, "activate", SECRET_PATH, "--version", "rv_20260706_v1"])
    capsys.readouterr()
    assert _audit_actor(caplog, "runtime_vault_secret_activate") == fake_redis.username

    cli_admin.main([*_ADMIN_ARGS, "inspect", SECRET_PATH])
    inspect_payload = json.loads(capsys.readouterr().out)
    assert inspect_payload["activation"]["activated_by"] == fake_redis.username


def test_delete_records_actor(
    fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, capsys, caplog
) -> None:
    caplog.set_level(logging.INFO, logger="wm_runtime_vault.audit")
    monkeypatch.setenv("WM_SECRET_VALUE", "postgres://user:pass@db/v1")
    cli_admin.main(
        [
            *_ADMIN_ARGS,
            "write",
            SECRET_PATH,
            "--value-env",
            "WM_SECRET_VALUE",
            "--version",
            "rv_20260706_v1",
        ]
    )
    capsys.readouterr()
    caplog.clear()

    cli_admin.main([*_ADMIN_ARGS, "delete", SECRET_PATH])
    capsys.readouterr()
    assert _audit_actor(caplog, "runtime_vault_secret_delete") == fake_redis.username


def test_actor_flag_overrides_whoami(
    fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, capsys, caplog
) -> None:
    caplog.set_level(logging.INFO, logger="wm_runtime_vault.audit")
    monkeypatch.setenv("WM_SECRET_VALUE", "postgres://user:pass@db/v1")
    cli_admin.main(
        [
            *_ADMIN_ARGS,
            "--actor",
            "cli-admin@ops",
            "write",
            SECRET_PATH,
            "--value-env",
            "WM_SECRET_VALUE",
            "--activate",
            "--version",
            "rv_20260706_v1",
        ]
    )
    capsys.readouterr()
    assert fake_redis.username != "cli-admin@ops"
    assert _audit_actor(caplog, "runtime_vault_secret_write") == "cli-admin@ops"
    assert _audit_actor(caplog, "runtime_vault_secret_activate") == "cli-admin@ops"
