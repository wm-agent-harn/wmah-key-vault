from __future__ import annotations

import io
import json
import sys

import pytest

from tests.integration._fake_redis import FakeRedis
from wm_runtime_vault import cli_admin


RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
SECRET_PATH = "prod/wm-lag/DATABASE_URL"
SECOND_SECRET_PATH = "prod/wm-lag/API_TOKEN"
OTHER_SECRET_PATH = "prod/wm-batch/BATCH_TOKEN"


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


def test_get_reads_active_and_named_version(fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    monkeypatch.setenv("WM_SECRET_VALUE_V1", "postgres://user:pass@db/v1")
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
            "WM_SECRET_VALUE_V1",
            "--activate",
            "--version",
            "rv_20260627_v1",
        ]
    )
    capsys.readouterr()

    monkeypatch.setenv("WM_SECRET_VALUE_V2", "postgres://user:pass@db/v2")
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
            "WM_SECRET_VALUE_V2",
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
            "get",
            SECRET_PATH,
        ]
    )
    latest_payload = json.loads(capsys.readouterr().out)
    assert latest_payload["path"] == SECRET_PATH
    assert latest_payload["version"] == "rv_20260627_v1"
    assert latest_payload["value"] == "postgres://user:pass@db/v1"
    assert latest_payload["is_active"] is True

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
            "--version",
            "rv_20260627_v2",
        ]
    )
    named_payload = json.loads(capsys.readouterr().out)
    assert named_payload["path"] == SECRET_PATH
    assert named_payload["version"] == "rv_20260627_v2"
    assert named_payload["value"] == "postgres://user:pass@db/v2"
    assert named_payload["is_active"] is False


def test_list_returns_matching_paths(fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    monkeypatch.setenv("WM_SECRET_VALUE", "postgres://user:pass@db/v1")
    monkeypatch.setenv("WM_API_TOKEN", "api-token-v1")
    monkeypatch.setenv("WM_BATCH_TOKEN", "batch-token-v1")
    for path, env_name, version in [
        (SECRET_PATH, "WM_SECRET_VALUE", "rv_20260627_v1"),
        (SECOND_SECRET_PATH, "WM_API_TOKEN", "rv_20260627_api_v1"),
        (OTHER_SECRET_PATH, "WM_BATCH_TOKEN", "rv_20260627_batch_v1"),
    ]:
        cli_admin.main(
            [
                "--redis-url",
                "redis://example/0",
                "--redis-key-prefix",
                "lag",
                "--master-key-fd",
                "3",
                "write",
                path,
                "--value-env",
                env_name,
                "--version",
                version,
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
            "list",
            "prod/wm-lag",
        ]
    )
    payload = json.loads(capsys.readouterr().out)
    assert payload == {
        "prefix": "prod/wm-lag",
        "paths": [SECOND_SECRET_PATH, SECRET_PATH],
    }


def test_delete_removes_all_versions_for_path(fake_redis: FakeRedis, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    monkeypatch.setenv("WM_SECRET_VALUE_V1", "postgres://user:pass@db/v1")
    monkeypatch.setenv("WM_SECRET_VALUE_V2", "postgres://user:pass@db/v2")
    for env_name, activate, version in [
        ("WM_SECRET_VALUE_V1", True, "rv delete v1"),
        ("WM_SECRET_VALUE_V2", False, "rv_delete_v2"),
    ]:
        argv = [
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--master-key-fd",
            "3",
            "write",
            SECRET_PATH,
            "--value-env",
            env_name,
            "--version",
            version,
        ]
        if activate:
            argv.append("--activate")
        cli_admin.main(argv)
        capsys.readouterr()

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
    payload = json.loads(capsys.readouterr().out)
    assert payload["path"] == SECRET_PATH
    assert payload["deleted_versions"] == ["rv delete v1", "rv_delete_v2"]
    assert payload["active_version"] == "rv delete v1"

    with pytest.raises(SystemExit) as excinfo:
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
    assert "runtime vault secret not found" in str(excinfo.value)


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
