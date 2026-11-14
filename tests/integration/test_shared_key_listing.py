"""AC4 shared-key / listing contract.

The only cross-service enumeration surface is the global `:paths` set (and, per
#12, a future prefix index). In real Redis, a per-service runtime-read grant
(`~{prefix}:runtime_vault:secret:{env}%2F{service}%2F* +@read`) does not match
that global key, so a scoped principal physically cannot list other services'
secrets; only admin/auditor grants (`~{prefix}:runtime_vault:*`) can. These
tests pin that contract against the fidelity-fixed fake so AC4 is unit-testable
without real Redis (real-Redis auditor coverage lands in PR3).
"""

from __future__ import annotations

import asyncio
import logging

import pytest

from tests.integration._fake_redis import FakeRedis, SharedRedisState
from wm_runtime_vault.models import RuntimeVaultPermissionError
from wm_runtime_vault.store import RuntimeVaultStore, canonical_runtime_vault_prefix

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
LAG_SECRET = "postgres://wm-lag@db/lag-secret-v1"
BATCH_SECRET = "postgres://wm-batch@db/batch-secret-v1"


def _seed_two_services(state: SharedRedisState) -> None:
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
            version="rv_list_lag",
            activate=True,
        )
        await admin.write_secret(
            path="prod/wm-batch/DATABASE_URL",
            value=BATCH_SECRET,
            env="prod",
            service="wm-batch",
            secret_name="DATABASE_URL",
            version="rv_list_batch",
            activate=True,
        )

    asyncio.run(seed())


def _scoped_store(state: SharedRedisState) -> RuntimeVaultStore:
    # Per-service runtime-read principal scoped to prod/wm-lag/* (no write grant),
    # mirroring the real rv_gateway ACL (`~...:secret:prod%2Fwm-lag%2F* +@read`).
    # Its grant does not cover the global `:paths` key, so listing is denied.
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


def test_scoped_principal_cannot_list_paths_and_audits_without_plaintext(
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.WARNING, logger="wm_runtime_vault.audit")
    state = SharedRedisState()
    _seed_two_services(state)
    store = _scoped_store(state)
    expected_prefix = canonical_runtime_vault_prefix("prod/wm-lag")

    async def scenario() -> None:
        with pytest.raises(RuntimeVaultPermissionError) as excinfo:
            await store.list_paths("prod/wm-lag")
        assert excinfo.value.operation == "list"
        assert excinfo.value.path is None
        # Compat: denying enumeration must not break the scoped principal's own
        # active-secret read (the Phase-1 wmah-secret-run path).
        resolved = await store.read_latest("prod/wm-lag/DATABASE_URL")
        assert resolved.value == LAG_SECRET

    asyncio.run(scenario())

    denied = [r for r in caplog.records if r.msg == "runtime_vault_permission_denied"]
    assert len(denied) == 1
    record = denied[0]
    assert record.runtime_vault_operation == "list"
    assert record.runtime_vault_prefix == expected_prefix
    assert record.runtime_vault_path == ""
    assert record.runtime_vault_version == ""
    # The audit trail must never carry secret plaintext.
    assert LAG_SECRET not in caplog.text
    assert BATCH_SECRET not in caplog.text


@pytest.mark.parametrize(
    "make_global_reader",
    [
        # admin: `~lag:runtime_vault:* +@all` — reads and writes global keys.
        pytest.param(
            lambda state: FakeRedis(
                state,
                readable_prefixes=("prod/",),
                writable_prefixes=("prod/",),
                readable_global_keys=True,
                username="rv_admin",
            ),
            id="admin",
        ),
        # auditor: `~lag:runtime_vault:* +@read` — reads global keys, never writes.
        # Full auditor role (no-decrypt, real ACL) lands in PR3; here we only pin
        # that its global-read grant is what makes cross-service listing possible.
        pytest.param(
            lambda state: FakeRedis(
                state,
                readable_prefixes=("prod/",),
                writable_prefixes=(),
                readable_global_keys=True,
                username="rv_auditor",
            ),
            id="auditor",
        ),
    ],
)
def test_admin_and_auditor_list_paths_across_services(
    caplog: pytest.LogCaptureFixture,
    make_global_reader,
) -> None:
    caplog.set_level(logging.WARNING, logger="wm_runtime_vault.audit")
    state = SharedRedisState()
    _seed_two_services(state)
    store = RuntimeVaultStore(
        make_global_reader(state), key_prefix="lag", master_key=RAW_MASTER_KEY
    )

    async def scenario() -> None:
        paths = await store.list_paths("prod")
        assert paths == ["prod/wm-batch/DATABASE_URL", "prod/wm-lag/DATABASE_URL"]

    asyncio.run(scenario())

    assert not [r for r in caplog.records if r.msg == "runtime_vault_permission_denied"]
