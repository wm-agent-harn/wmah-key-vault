from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable

import pytest

from tests.integration._fake_redis import FakeRedis, SharedRedisState
from wm_runtime_vault.models import RuntimeVaultPermissionError
from wm_runtime_vault.store import RuntimeVaultStore

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
LAG_SECRET = "postgres://wm-lag@db/lag-secret-v1"
BATCH_SECRET = "postgres://wm-batch@db/batch-secret-v1"


def _seed_admin_secrets(state: SharedRedisState) -> None:
    async def seed() -> None:
        admin = RuntimeVaultStore(
            FakeRedis(state, readable_prefixes=("prod/",), writable_prefixes=("prod/",)),
            key_prefix="lag",
            master_key=RAW_MASTER_KEY,
        )
        await admin.write_secret(
            path="prod/wm-lag/DATABASE_URL",
            value=LAG_SECRET,
            env="prod",
            service="wm-lag",
            secret_name="DATABASE_URL",
            version="rv_pd_lag",
            activate=True,
        )
        await admin.write_secret(
            path="prod/wm-batch/DATABASE_URL",
            value=BATCH_SECRET,
            env="prod",
            service="wm-batch",
            secret_name="DATABASE_URL",
            version="rv_pd_batch",
            activate=True,
        )

    asyncio.run(seed())


def _scoped_store(state: SharedRedisState) -> RuntimeVaultStore:
    # Read-only principal scoped to prod/wm-lag/* (no write grant anywhere),
    # mirroring the real rv_gateway ACL (`~...:secret:prod%2Fwm-lag%2F* +@read`).
    return RuntimeVaultStore(
        FakeRedis(
            state,
            readable_prefixes=("prod/wm-lag/",),
            writable_prefixes=(),
            username="rv_gateway",
        ),
        key_prefix="lag",
        master_key=RAW_MASTER_KEY,
    )


StoreOp = Callable[[RuntimeVaultStore], Awaitable[object]]


def _read_other_service(store: RuntimeVaultStore) -> Awaitable[object]:
    return store.read_latest("prod/wm-batch/DATABASE_URL")


def _inspect_other_service(store: RuntimeVaultStore) -> Awaitable[object]:
    return store.list_secret_versions(
        env="prod", service="wm-batch", secret_name="DATABASE_URL"
    )


def _write_without_grant(store: RuntimeVaultStore) -> Awaitable[object]:
    return store.write_secret(
        path="prod/wm-lag/NEW_SECRET",
        value="should-never-be-written",
        env="prod",
        service="wm-lag",
        secret_name="NEW_SECRET",
        version="rv_pd_new",
    )


def _activate_without_grant(store: RuntimeVaultStore) -> Awaitable[object]:
    return store.activate_secret("prod/wm-lag/DATABASE_URL", "rv_pd_lag")


def _delete_without_grant(store: RuntimeVaultStore) -> Awaitable[object]:
    return store.delete_secret("prod/wm-lag/DATABASE_URL")


def _deactivate_without_grant(store: RuntimeVaultStore) -> Awaitable[object]:
    return store.deactivate_secret("prod/wm-lag/DATABASE_URL")


@pytest.mark.parametrize(
    ("operation", "expected_op", "expected_path", "expected_version", "expected_prefix"),
    [
        (_read_other_service, "read", "prod/wm-batch/DATABASE_URL", "", ""),
        (_inspect_other_service, "inspect", "prod/wm-batch/DATABASE_URL", "", ""),
        (_write_without_grant, "write", "prod/wm-lag/NEW_SECRET", "rv_pd_new", ""),
        (_activate_without_grant, "activate", "prod/wm-lag/DATABASE_URL", "rv_pd_lag", ""),
        (_delete_without_grant, "delete", "prod/wm-lag/DATABASE_URL", "", ""),
        (_deactivate_without_grant, "deactivate", "prod/wm-lag/DATABASE_URL", "", ""),
    ],
    ids=["read", "inspect", "write", "activate", "delete", "deactivate"],
)
def test_denied_operation_raises_typed_error_and_audits_without_plaintext(
    caplog: pytest.LogCaptureFixture,
    operation: StoreOp,
    expected_op: str,
    expected_path: str,
    expected_version: str,
    expected_prefix: str,
) -> None:
    caplog.set_level(logging.WARNING, logger="wm_runtime_vault.audit")
    state = SharedRedisState()
    _seed_admin_secrets(state)
    store = _scoped_store(state)

    async def scenario() -> None:
        with pytest.raises(RuntimeVaultPermissionError) as excinfo:
            await operation(store)
        assert excinfo.value.operation == expected_op
        assert excinfo.value.path == expected_path

    asyncio.run(scenario())

    denied = [r for r in caplog.records if r.msg == "runtime_vault_permission_denied"]
    assert len(denied) == 1
    record = denied[0]
    assert record.runtime_vault_operation == expected_op
    assert record.runtime_vault_path == expected_path
    assert record.runtime_vault_version == expected_version
    assert record.runtime_vault_prefix == expected_prefix
    # The audit trail must never carry the secret plaintext.
    assert LAG_SECRET not in caplog.text
    assert BATCH_SECRET not in caplog.text


def test_scoped_principal_reads_own_path_without_permission_denied(
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.WARNING, logger="wm_runtime_vault.audit")
    state = SharedRedisState()
    _seed_admin_secrets(state)
    store = _scoped_store(state)

    async def scenario() -> None:
        resolved = await store.read_latest("prod/wm-lag/DATABASE_URL")
        assert resolved.value == LAG_SECRET

    asyncio.run(scenario())

    assert not [r for r in caplog.records if r.msg == "runtime_vault_permission_denied"]
