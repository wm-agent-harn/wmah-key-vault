from __future__ import annotations

import pytest

from wm_runtime_vault import cli_run



def test_cli_run_parser_exposes_manifest_and_command_surface() -> None:
    parser = cli_run.build_parser()
    assert parser.prog == "wmah-secret-run"
    help_text = parser.format_help()
    assert "write" not in help_text
    assert "activate" not in help_text
    assert "inspect" not in help_text



def test_cli_run_requires_target_command() -> None:
    with pytest.raises(SystemExit) as excinfo:
        cli_run.main([
            "--redis-url",
            "redis://example/0",
            "--redis-key-prefix",
            "lag",
            "--manifest",
            "runtime-vault.yaml",
            "--master-key-fd",
            "3",
        ])
    assert "target command is required" in str(excinfo.value)



def test_cli_run_forwards_to_runtime_runner(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: dict[str, object] = {}

    def fake_run_runtime_vault_command(**kwargs):
        calls.update(kwargs)

    monkeypatch.setattr(cli_run, "run_runtime_vault_command", fake_run_runtime_vault_command)

    exit_code = cli_run.main([
        "--redis-url",
        "redis://example/0",
        "--redis-key-prefix",
        "lag",
        "--manifest",
        "runtime-vault.yaml",
        "--master-key-fd",
        "3",
        "--",
        "python3",
        "-c",
        "print('ok')",
    ])
    assert exit_code == 0
    assert calls == {
        "redis_url": ["redis://example/0"],
        "redis_key_prefix": "lag",
        "manifest_path": "runtime-vault.yaml",
        "argv": ["python3", "-c", "print('ok')"],
        "master_key_file": None,
        "master_key_fd": 3,
        "allow_dev_key": False,
        "env": None,
        "allow_env_fallback": False,
    }


def test_cli_run_forwards_multiple_redis_urls(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: dict[str, object] = {}

    def fake_run_runtime_vault_command(**kwargs):
        calls.update(kwargs)

    monkeypatch.setattr(cli_run, "run_runtime_vault_command", fake_run_runtime_vault_command)

    exit_code = cli_run.main([
        "--redis-url",
        "redis://node-a/0",
        "--redis-url",
        "redis://node-b/0",
        "--redis-key-prefix",
        "lag",
        "--manifest",
        "runtime-vault.yaml",
        "--master-key-fd",
        "3",
        "--",
        "python3",
        "-c",
        "print('ok')",
    ])
    assert exit_code == 0
    assert calls["redis_url"] == ["redis://node-a/0", "redis://node-b/0"]


def test_cli_run_forwards_env_and_allow_env_fallback(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: dict[str, object] = {}

    def fake_run_runtime_vault_command(**kwargs):
        calls.update(kwargs)

    monkeypatch.setattr(cli_run, "run_runtime_vault_command", fake_run_runtime_vault_command)

    exit_code = cli_run.main([
        "--redis-url",
        "redis://example/0",
        "--redis-key-prefix",
        "lag",
        "--manifest",
        "runtime-vault.yaml",
        "--master-key-fd",
        "3",
        "--env",
        "dev",
        "--allow-env-fallback",
        "--",
        "python3",
        "-c",
        "print('ok')",
    ])
    assert exit_code == 0
    assert calls["env"] == "dev"
    assert calls["allow_env_fallback"] is True


def test_cli_run_dev_key_defaults_dev_path_and_allows(
    monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    calls: dict[str, object] = {}
    monkeypatch.setattr(
        cli_run, "run_runtime_vault_command", lambda **kwargs: calls.update(kwargs)
    )

    exit_code = cli_run.main([
        "--redis-url",
        "redis://example/0",
        "--redis-key-prefix",
        "lag",
        "--manifest",
        "runtime-vault.yaml",
        "--dev-key",
        "--",
        "python3",
        "-c",
        "print('ok')",
    ])

    assert exit_code == 0
    assert calls["allow_dev_key"] is True
    assert calls["master_key_file"] == str(tmp_path / ".wmah-key-vault" / "master.key")


def test_cli_run_allow_dev_key_flag_only_does_not_default_path(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: dict[str, object] = {}
    monkeypatch.setattr(
        cli_run, "run_runtime_vault_command", lambda **kwargs: calls.update(kwargs)
    )

    exit_code = cli_run.main([
        "--redis-url",
        "redis://example/0",
        "--redis-key-prefix",
        "lag",
        "--manifest",
        "runtime-vault.yaml",
        "--allow-dev-key",
        "--master-key-fd",
        "3",
        "--",
        "python3",
        "-c",
        "print('ok')",
    ])

    assert exit_code == 0
    assert calls["allow_dev_key"] is True
    assert calls["master_key_file"] is None
    assert calls["master_key_fd"] == 3


def test_cli_run_dev_key_does_not_override_explicit_master_key_fd(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: dict[str, object] = {}
    monkeypatch.setattr(
        cli_run, "run_runtime_vault_command", lambda **kwargs: calls.update(kwargs)
    )

    exit_code = cli_run.main([
        "--redis-url",
        "redis://example/0",
        "--redis-key-prefix",
        "lag",
        "--manifest",
        "runtime-vault.yaml",
        "--dev-key",
        "--master-key-fd",
        "3",
        "--",
        "python3",
        "-c",
        "print('ok')",
    ])

    assert exit_code == 0
    assert calls["allow_dev_key"] is True
    assert calls["master_key_file"] is None
    assert calls["master_key_fd"] == 3
