from __future__ import annotations

import asyncio
import logging
from pathlib import Path

import pytest

from tests.integration._fake_redis import FakeRedis, SharedRedisState, runner_env, tamper_envelope_service
from wm_runtime_vault.bootstrap import RuntimeVaultRunnerError, prepare_runtime_vault_command
from wm_runtime_vault.models import RuntimeVaultAuditError, RuntimeVaultCryptoError
from wm_runtime_vault.store import RuntimeVaultStore

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
OTHER_MASTER_KEY = b"abcdef0123456789abcdef0123456789"
PATH = "prod/wm-lag/DATABASE_URL"
SECRET_VALUE = "postgres://user:pass@db/secret"



def test_decrypt_failure_logging_does_not_leak_plaintext(caplog) -> None:
    caplog.set_level(logging.WARNING, logger="wm_runtime_vault.audit")

    async def scenario() -> None:
        state = SharedRedisState()
        writer_store = RuntimeVaultStore(FakeRedis(state), key_prefix="lag", master_key=RAW_MASTER_KEY)
        await writer_store.write_secret(
            path=PATH,
            value=SECRET_VALUE,
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_log_v1",
            activate=True,
        )
        reader_store = RuntimeVaultStore(FakeRedis(state), key_prefix="lag", master_key=OTHER_MASTER_KEY)
        with pytest.raises(RuntimeVaultCryptoError, match="runtime vault decryption failed"):
            await reader_store.read_version(PATH, "rv_log_v1")

    asyncio.run(scenario())
    assert "runtime_vault_decrypt_failure" in caplog.text
    assert SECRET_VALUE not in caplog.text


def test_record_integrity_failure_logging_does_not_leak_plaintext(caplog) -> None:
    caplog.set_level(logging.WARNING, logger="wm_runtime_vault.audit")

    async def scenario() -> None:
        state = SharedRedisState()
        redis = FakeRedis(state)
        store = RuntimeVaultStore(redis, key_prefix="lag", master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path=PATH,
            value=SECRET_VALUE,
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_log_integrity_v1",
            activate=True,
        )
        tamper_envelope_service(redis, store.version_key(PATH, "rv_log_integrity_v1"), "other-service")
        with pytest.raises(RuntimeVaultCryptoError, match="runtime vault decryption failed"):
            await store.read_version(PATH, "rv_log_integrity_v1")

    asyncio.run(scenario())
    assert "runtime_vault_decrypt_failure" in caplog.text
    assert SECRET_VALUE not in caplog.text


def test_malformed_record_metadata_logging_does_not_leak_plaintext(caplog) -> None:
    caplog.set_level(logging.WARNING, logger="wm_runtime_vault.audit")

    async def scenario() -> None:
        state = SharedRedisState()
        redis = FakeRedis(state)
        store = RuntimeVaultStore(redis, key_prefix="lag", master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path=PATH,
            value=SECRET_VALUE,
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_log_metadata_v1",
            activate=True,
        )
        version_key = store.version_key(PATH, "rv_log_metadata_v1")
        del state.hashes[version_key]["env"]
        with pytest.raises(RuntimeVaultCryptoError, match="runtime vault decryption failed"):
            await store.read_version(PATH, "rv_log_metadata_v1")

    asyncio.run(scenario())
    assert "runtime_vault_decrypt_failure" in caplog.text
    assert SECRET_VALUE not in caplog.text



def test_runner_resolution_logging_does_not_leak_plaintext(caplog, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    caplog.set_level(logging.WARNING, logger="wm_runtime_vault.audit")

    async def scenario() -> None:
        state = SharedRedisState()
        store = RuntimeVaultStore(FakeRedis(state), key_prefix="lag", master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path=PATH,
            value=SECRET_VALUE,
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_log_v2",
            activate=True,
        )
        manifest = tmp_path / "runtime-vault.yaml"
        manifest.write_text("DATABASE_URL:\n  path: prod/wm-lag/DATABASE_URL\n", encoding="utf-8")
        monkeypatch.setattr("wm_runtime_vault.bootstrap.load_master_key", lambda **_kwargs: OTHER_MASTER_KEY)
        with pytest.raises(RuntimeVaultRunnerError, match="runtime vault decryption failed"):
            await prepare_runtime_vault_command(
                redis_url="redis://example/0",
                redis_key_prefix="lag",
                manifest_path=str(manifest),
                argv=["python3", "-c", "print('ok')"],
                master_key_fd=3,
                base_env=runner_env(),
                redis_client_factory=lambda _url: FakeRedis(state),
            )

    asyncio.run(scenario())
    assert "runtime_vault_decrypt_failure" in caplog.text
    assert "runtime_vault_runner_resolution_failure" in caplog.text
    assert SECRET_VALUE not in caplog.text


def test_success_logging_emits_audit_events_without_leaking_plaintext(
    caplog,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    caplog.set_level(logging.INFO, logger="wm_runtime_vault.audit")

    async def scenario() -> None:
        state = SharedRedisState()
        store = RuntimeVaultStore(FakeRedis(state), key_prefix="lag", master_key=RAW_MASTER_KEY)
        metadata = await store.write_secret(
            path=PATH,
            value=SECRET_VALUE,
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_log_success_v1",
            activate=False,
            actor="writer",
        )
        activation = await store.activate_secret(PATH, metadata.version, actor="operator")
        manifest = tmp_path / "runtime-vault.yaml"
        manifest.write_text("DATABASE_URL:\n  path: prod/wm-lag/DATABASE_URL\n", encoding="utf-8")
        monkeypatch.setattr("wm_runtime_vault.bootstrap.load_master_key", lambda **_kwargs: RAW_MASTER_KEY)
        prepared = await prepare_runtime_vault_command(
            redis_url="redis://example/0",
            redis_key_prefix="lag",
            manifest_path=str(manifest),
            argv=["python3", "-c", "print('ok')"],
            master_key_fd=3,
            redis_client_factory=lambda _url: FakeRedis(state),
            base_env=runner_env(),
        )
        assert activation.version == metadata.version
        assert prepared.env["DATABASE_URL"] == SECRET_VALUE

    asyncio.run(scenario())

    events = [record.msg for record in caplog.records]
    assert "runtime_vault_secret_write" in events
    assert "runtime_vault_secret_activate" in events
    assert "runtime_vault_read_access" in events
    assert "runtime_vault_runner_inject_success" in events

    write_record = next(record for record in caplog.records if record.msg == "runtime_vault_secret_write")
    assert write_record.runtime_vault_path == PATH
    assert write_record.runtime_vault_version == "rv_log_success_v1"
    assert write_record.runtime_vault_actor == "writer"
    assert write_record.runtime_vault_activated is False

    activate_record = next(record for record in caplog.records if record.msg == "runtime_vault_secret_activate")
    assert activate_record.runtime_vault_path == PATH
    assert activate_record.runtime_vault_version == "rv_log_success_v1"
    assert activate_record.runtime_vault_actor == "operator"

    inject_record = next(record for record in caplog.records if record.msg == "runtime_vault_runner_inject_success")
    assert inject_record.runtime_vault_command == "python3"
    assert inject_record.runtime_vault_secret_count == 1
    assert inject_record.runtime_vault_env_vars == ("DATABASE_URL",)
    assert inject_record.runtime_vault_runner_principal == "rv_gateway"
    assert inject_record.runtime_vault_runner_provenance == "gateway_bootstrap"
    assert SECRET_VALUE not in caplog.text


def test_read_list_delete_logging_do_not_leak_plaintext(caplog) -> None:
    caplog.set_level(logging.INFO, logger="wm_runtime_vault.audit")

    async def scenario() -> None:
        state = SharedRedisState()
        store = RuntimeVaultStore(FakeRedis(state), key_prefix="lag", master_key=RAW_MASTER_KEY)
        await store.write_secret(
            path=PATH,
            value=SECRET_VALUE,
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_log_delete_v1",
            activate=True,
        )
        resolved = await store.read_latest(PATH)
        paths = await store.list_paths("prod/wm-lag")
        deletion = await store.delete_secret(PATH)

        assert resolved.value == SECRET_VALUE
        assert paths == [PATH]
        assert deletion.deleted_versions == ("rv_log_delete_v1",)

    asyncio.run(scenario())

    events = [record.msg for record in caplog.records]
    assert "runtime_vault_read_access" in events
    assert "runtime_vault_secret_delete" in events

    list_record = next(
        record
        for record in caplog.records
        if record.msg == "runtime_vault_read_access" and hasattr(record, "runtime_vault_prefix")
    )
    assert list_record.runtime_vault_prefix == "prod/wm-lag"
    assert list_record.runtime_vault_path_count == 1

    delete_record = next(record for record in caplog.records if record.msg == "runtime_vault_secret_delete")
    assert delete_record.runtime_vault_path == PATH
    assert delete_record.runtime_vault_deleted_version_count == 1
    assert delete_record.runtime_vault_active_version == "rv_log_delete_v1"
    assert SECRET_VALUE not in caplog.text


def test_inline_activation_logging_emits_activate_event_without_leaking_plaintext(caplog) -> None:
    caplog.set_level(logging.INFO, logger="wm_runtime_vault.audit")

    async def scenario() -> None:
        state = SharedRedisState()
        store = RuntimeVaultStore(FakeRedis(state), key_prefix="lag", master_key=RAW_MASTER_KEY)
        metadata = await store.write_secret(
            path=PATH,
            value=SECRET_VALUE,
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_log_inline_activate_v1",
            activate=True,
            actor="writer",
        )
        assert metadata.is_active is True

    asyncio.run(scenario())

    events = [record.msg for record in caplog.records]
    assert "runtime_vault_secret_write" in events
    assert "runtime_vault_secret_activate" in events

    activate_record = next(record for record in caplog.records if record.msg == "runtime_vault_secret_activate")
    assert activate_record.runtime_vault_path == PATH
    assert activate_record.runtime_vault_version == "rv_log_inline_activate_v1"
    assert activate_record.runtime_vault_actor == "writer"
    assert SECRET_VALUE not in caplog.text


class _FakeRedisWithStream(FakeRedis):
    def __init__(self, *args: object, **kwargs: object) -> None:
        super().__init__(*args, **kwargs)  # type: ignore[arg-type]
        self.stream: list[dict[str, str]] = []

    async def xadd(self, key: str, fields: dict[str, str]) -> str:
        self.stream.append(dict(fields))
        return f"{len(self.stream)}-0"


REVEAL_REASON = "INC-4242 operator note that must stay out of the process log"


def test_reveal_logging_does_not_leak_plaintext_or_the_reason(caplog) -> None:
    """All three reveal outcomes — disclosed, audit not written, decrypt failed — through
    every level of the package logger. The reason is operator free text whose durable home
    is the audit stream; the process log carries who/what/which version, never why."""
    caplog.set_level(logging.DEBUG, logger="wm_runtime_vault")

    async def scenario() -> None:
        state = SharedRedisState()
        writer = RuntimeVaultStore(FakeRedis(state), key_prefix="lag", master_key=RAW_MASTER_KEY)
        await writer.write_secret(
            path=PATH,
            value=SECRET_VALUE,
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_log_reveal_v1",
            activate=True,
        )

        disclosed = _FakeRedisWithStream(state)
        resolved = await RuntimeVaultStore(
            disclosed, key_prefix="lag", master_key=RAW_MASTER_KEY
        ).reveal_version(PATH, actor="operator", reason=REVEAL_REASON)
        assert resolved.value == SECRET_VALUE
        for entry in disclosed.stream:
            for field_value in entry.values():
                assert SECRET_VALUE not in field_value

        # No xadd on the client: the strict emitter refuses before any decrypt.
        with pytest.raises(RuntimeVaultAuditError):
            await RuntimeVaultStore(
                FakeRedis(state), key_prefix="lag", master_key=RAW_MASTER_KEY
            ).reveal_version(PATH, actor="operator", reason=REVEAL_REASON)

        with pytest.raises(RuntimeVaultCryptoError):
            await RuntimeVaultStore(
                _FakeRedisWithStream(state), key_prefix="lag", master_key=OTHER_MASTER_KEY
            ).reveal_version(PATH, actor="operator", reason=REVEAL_REASON)

    asyncio.run(scenario())

    events = [record.msg for record in caplog.records]
    assert "runtime_vault_reveal_authorized" in events
    assert "runtime_vault_audit_emit_failure" not in events  # no-xadd fails before the try
    assert "runtime_vault_decrypt_failure" in events
    authorized = next(r for r in caplog.records if r.msg == "runtime_vault_reveal_authorized")
    assert authorized.runtime_vault_path == PATH
    assert authorized.runtime_vault_version == "rv_log_reveal_v1"
    assert authorized.runtime_vault_actor == "operator"
    assert SECRET_VALUE not in caplog.text
    assert REVEAL_REASON not in caplog.text
    for record in caplog.records:
        assert SECRET_VALUE not in str(record.__dict__)
        assert REVEAL_REASON not in str(record.__dict__)
