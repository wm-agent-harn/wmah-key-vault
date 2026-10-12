"""Metadata reads without a master key (#44).

The vault can now be constructed without a master key so an operator gets read-only
visibility (paths, versions, activation state) without the ability to reveal any
secret value. Two contracts matter most here:

1. A missing key must NOT be reported as a decryption failure. read_version catches
   RuntimeVaultCryptoError to emit decrypt_failure, and resolution_status maps that to
   "decrypt_failed" — if the missing-key error were caught there, an operator would
   read "decrypt_failed" and conclude the stored secret is corrupt.
2. The audit stream must record whether the caller could decrypt, and can_decrypt must
   survive the _AUDIT_STREAM_ALLOWED_FIELDS gate rather than being silently dropped.
3. Keyless means read-only at the STORE, not only at the CLI (#46). activate/delete
   (and deactivate, kv#90) never decrypt, so nothing cryptographic stops them; the guard
   is policy, and these tests are what keeps the policy from being a comment.
"""

from __future__ import annotations

import argparse
import asyncio
import logging

import pytest

from tests.integration._fake_redis import FakeRedis
from wm_runtime_vault.cli_admin import METADATA_ONLY_COMMANDS, _command_label, run_command
from wm_runtime_vault.models import (
    RuntimeVaultCryptoError,
    RuntimeVaultMasterKeyRequiredError,
)
from wm_runtime_vault.store import RuntimeVaultStore

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
PATH = "prod/wm-lag/DATABASE_URL"
VALUE = "postgres://user:pw@db/prod"


class FakeRedisWithStream(FakeRedis):
    """FakeRedis that captures xadd entries so emitted audit fields can be asserted."""

    def __init__(self, *args: object, **kwargs: object) -> None:
        super().__init__(*args, **kwargs)  # type: ignore[arg-type]
        self.stream: list[dict[str, str]] = []

    async def xadd(self, key: str, fields: dict[str, str]) -> str:
        self.stream.append({"_stream": key, **fields})
        return f"{len(self.stream)}-0"


async def _seed(redis: FakeRedis) -> None:
    """Write one activated secret using a key-bearing store."""
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)
    await store.write_secret(
        path=PATH, value=VALUE, env="prod", service="wm-lag",
        secret_name="DATABASE_URL", version="rv_v1", activate=True,
    )


def _metadata_store(redis: FakeRedis) -> RuntimeVaultStore:
    return RuntimeVaultStore(redis, key_prefix="wmah")


# --- contract 1: a missing key is not a crypto failure -----------------------------


def test_master_key_required_error_is_not_a_crypto_error() -> None:
    """Inheriting from RuntimeVaultCryptoError would make resolution_status report
    "decrypt_failed" for a missing key — the misdiagnosis this whole split prevents."""
    assert issubclass(RuntimeVaultMasterKeyRequiredError, Exception)
    assert not issubclass(RuntimeVaultMasterKeyRequiredError, RuntimeVaultCryptoError)


def test_read_without_master_key_raises_named_error_and_emits_no_decrypt_failure() -> None:
    async def scenario() -> None:
        redis = FakeRedisWithStream()
        await _seed(redis)
        redis.stream.clear()

        store = _metadata_store(redis)
        with pytest.raises(RuntimeVaultMasterKeyRequiredError):
            await store.read_version(PATH, "rv_v1")
        with pytest.raises(RuntimeVaultMasterKeyRequiredError):
            await store.read_latest(PATH)

        emitted = {entry.get("event_type") for entry in redis.stream}
        assert "decrypt_failure" not in emitted, (
            "a missing master key must not be recorded as a decryption failure"
        )

    asyncio.run(scenario())


def test_read_latest_reports_the_missing_key_before_a_missing_path() -> None:
    """read_latest resolves the activation pointer first, so a path with no active
    version raises NotFound before ever reaching read_version's guard. Without its own
    guard a keyless caller would be told the path is missing rather than that it holds
    no key — the wrong diagnosis, and one that differs per path."""

    async def scenario() -> None:
        store = _metadata_store(FakeRedisWithStream())
        with pytest.raises(RuntimeVaultMasterKeyRequiredError):
            await store.read_latest("prod/wm-lag/NEVER_WRITTEN")

    asyncio.run(scenario())


def test_resolution_status_does_not_report_decrypt_failed_without_a_key() -> None:
    """env check's backing call must surface the missing key, not claim corruption."""

    async def scenario() -> None:
        redis = FakeRedisWithStream()
        await _seed(redis)

        store = _metadata_store(redis)
        with pytest.raises(RuntimeVaultMasterKeyRequiredError):
            await store.resolution_status(PATH)

    asyncio.run(scenario())


def test_write_without_master_key_raises_named_error() -> None:
    async def scenario() -> None:
        store = _metadata_store(FakeRedisWithStream())
        with pytest.raises(RuntimeVaultMasterKeyRequiredError):
            await store.write_secret(
                path=PATH, value=VALUE, env="prod", service="wm-lag",
                secret_name="DATABASE_URL", version="rv_v2",
            )

    asyncio.run(scenario())


# --- contract 3: keyless means read-only at the store, not just the CLI (#46) -------


def test_activate_without_master_key_raises_named_error_and_changes_nothing() -> None:
    """A keyless store must refuse to move the activation pointer. The assertions go
    past the exception on purpose: the failure mode worth preventing is not "no error"
    but "error raised after the pointer already moved"."""

    async def scenario() -> None:
        redis = FakeRedisWithStream()
        await _seed(redis)
        await RuntimeVaultStore(
            redis, key_prefix="wmah", master_key=RAW_MASTER_KEY
        ).write_secret(
            path=PATH, value=VALUE, env="prod", service="wm-lag",
            secret_name="DATABASE_URL", version="rv_v2",
        )
        redis.stream.clear()

        store = _metadata_store(redis)
        with pytest.raises(RuntimeVaultMasterKeyRequiredError):
            await store.activate_secret(PATH, "rv_v2")
        # set_active_version delegates to activate_secret; asserting it here keeps the
        # wrapper from becoming an unguarded second door.
        with pytest.raises(RuntimeVaultMasterKeyRequiredError):
            await store.set_active_version(
                env="prod", service="wm-lag", secret_name="DATABASE_URL", version="rv_v2"
            )

        activation = await store.get_activation(PATH)
        assert activation is not None and activation.version == "rv_v1", (
            "the activation pointer moved despite the guard"
        )
        assert redis.stream == [], (
            "the guard must sit above _permission_guard: a caller who cannot perform the "
            "operation at all should leave no audit trail for it"
        )

    asyncio.run(scenario())


def test_delete_without_master_key_raises_named_error_and_changes_nothing() -> None:
    async def scenario() -> None:
        redis = FakeRedisWithStream()
        await _seed(redis)
        redis.stream.clear()

        store = _metadata_store(redis)
        with pytest.raises(RuntimeVaultMasterKeyRequiredError):
            await store.delete_secret(PATH)

        # Checked BEFORE the reads below: list_paths and list_secret_versions emit
        # read_access events of their own, which would mask an emission by the guard.
        assert redis.stream == [], (
            "the guard must sit above _permission_guard: a caller who cannot perform the "
            "operation at all should leave no audit trail for it"
        )

        assert PATH in await store.list_paths("prod"), "the path was deleted despite the guard"
        versions = await store.list_secret_versions(
            env="prod", service="wm-lag", secret_name="DATABASE_URL"
        )
        assert [item.version for item in versions] == ["rv_v1"]

    asyncio.run(scenario())


def test_deactivate_without_master_key_raises_named_error_and_changes_nothing() -> None:
    async def scenario() -> None:
        redis = FakeRedisWithStream()
        await _seed(redis)
        redis.stream.clear()

        store = _metadata_store(redis)
        with pytest.raises(RuntimeVaultMasterKeyRequiredError) as excinfo:
            await store.deactivate_secret(PATH, actor="alice")

        assert excinfo.value.operation == "deactivate"
        assert redis.stream == [], (
            "the guard must sit above _permission_guard: a caller who cannot perform the "
            "operation at all should leave no audit trail for it"
        )
        activation = await store.get_activation(PATH)
        assert activation is not None and activation.version == "rv_v1", (
            "the activation pointer was removed despite the guard"
        )

    asyncio.run(scenario())


# --- metadata reads succeed without a key ------------------------------------------


def test_metadata_reads_succeed_without_a_master_key() -> None:
    async def scenario() -> None:
        redis = FakeRedisWithStream()
        await _seed(redis)

        store = _metadata_store(redis)
        assert PATH in await store.list_paths("prod")

        versions = await store.list_secret_versions(
            env="prod", service="wm-lag", secret_name="DATABASE_URL"
        )
        assert [item.version for item in versions] == ["rv_v1"]

        activation = await store.get_activation(PATH)
        assert activation is not None and activation.version == "rv_v1"

    asyncio.run(scenario())


def test_metadata_reads_never_expose_the_plaintext_value() -> None:
    async def scenario() -> None:
        redis = FakeRedisWithStream()
        await _seed(redis)
        redis.stream.clear()

        store = _metadata_store(redis)
        await store.list_paths("prod")
        versions = await store.list_secret_versions(
            env="prod", service="wm-lag", secret_name="DATABASE_URL"
        )

        assert VALUE not in repr(versions)
        for entry in redis.stream:
            for field_value in entry.values():
                assert VALUE not in field_value

    asyncio.run(scenario())


# --- contract 2: can_decrypt reaches the stream ------------------------------------


def test_can_decrypt_is_emitted_and_survives_the_allowlist(
    caplog: pytest.LogCaptureFixture,
) -> None:
    async def scenario() -> None:
        redis = FakeRedisWithStream()
        await _seed(redis)
        keyed = [e.get("can_decrypt") for e in redis.stream]
        assert keyed and set(keyed) == {"true"}

        redis.stream.clear()
        await _metadata_store(redis).list_paths("prod")
        unkeyed = [e.get("can_decrypt") for e in redis.stream]
        assert unkeyed and set(unkeyed) == {"false"}

    with caplog.at_level(logging.ERROR):
        asyncio.run(scenario())

    assert "runtime_vault_audit_field_rejected" not in caplog.text, (
        "can_decrypt was dropped by _AUDIT_STREAM_ALLOWED_FIELDS"
    )


# --- CLI branch: which commands may run without a key -------------------------------


def _args(command: str, *, env_command: str | None = None) -> argparse.Namespace:
    return argparse.Namespace(
        command=command,
        env_command=env_command,
        redis_url=["redis://localhost:6379/0"],
        redis_key_prefix="wmah",
        master_key_file=None,
        master_key_fd=None,
        dev_key=False,
        allow_dev_key=False,
        actor=None,
    )


@pytest.mark.parametrize("command", ["get", "write", "activate", "deactivate", "delete"])
def test_key_requiring_commands_fail_before_touching_redis(command: str) -> None:
    with pytest.raises(ValueError) as excinfo:
        asyncio.run(run_command(_args(command)))
    message = str(excinfo.value)
    assert "requires a master key" in message
    assert command in message


def test_env_check_requires_a_key_and_is_named_precisely() -> None:
    """env check decrypts via resolution_status, so it stays key-gated. The message
    must name 'env check' rather than the bare 'env' subparser."""
    with pytest.raises(ValueError) as excinfo:
        asyncio.run(run_command(_args("env", env_command="check")))
    assert "'env check' requires a master key" in str(excinfo.value)


def test_metadata_commands_are_not_rejected_for_a_missing_key() -> None:
    """list/inspect must get past the key gate; they fail later on Redis instead."""
    for command in sorted(METADATA_ONLY_COMMANDS):
        with pytest.raises(Exception) as excinfo:
            asyncio.run(run_command(_args(command)))
        assert "requires a master key" not in str(excinfo.value)


def test_command_label_reports_env_subcommands() -> None:
    assert _command_label(_args("get")) == "get"
    assert _command_label(_args("env", env_command="check")) == "env check"
