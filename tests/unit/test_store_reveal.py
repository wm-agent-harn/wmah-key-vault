"""reveal_version (#67): the audit record is written BEFORE the value is decrypted.

The property that matters is fail-closed: no plaintext leaves reveal_version unless its
read_access(outcome=authorized) entry is already in the stream. The best-effort emitter
the rest of the store uses cannot carry that property — it returns quietly when the
client has no xadd, writes the entry minus a rejected field, and swallows XADD errors —
so each of those three ways is exercised here against the strict emitter.

The regression half pins read_version: the runner and `wmah-secret get` keep their
post-read outcome=ok event, with exactly the field set they emitted before #67.
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import asdict

import pytest
from redis.exceptions import ReadOnlyError

import wm_runtime_vault.store as store_module
from tests.integration._fake_redis import FakeRedis, SharedRedisState, tamper_envelope_service
from wm_runtime_vault.models import (
    RuntimeVaultAuditError,
    RuntimeVaultCryptoError,
    RuntimeVaultMasterKeyRequiredError,
    RuntimeVaultNotFoundError,
    RuntimeVaultPermissionError,
)
from wm_runtime_vault.store import REVEAL_REASON_MAX_LENGTH, RuntimeVaultStore

RAW_MASTER_KEY = b"0123456789abcdef0123456789abcdef"
OTHER_MASTER_KEY = b"abcdef0123456789abcdef0123456789"
PATH = "prod/wm-lag/DATABASE_URL"
OTHER_SERVICE_PATH = "prod/wm-batch/DATABASE_URL"
SECRET_V1 = "CANARY-postgres://user:REVEALpwV1@db/prod"
SECRET_V2 = "CANARY-postgres://user:REVEALpwV2@db/prod"
ACTOR = "alice"
REASON = "INC-1234 verify rotated DSN"

# What the post-read event of read_version carried before #67. Asserted as an exact set
# so that a field added to (or dropped from) the runner's event is a red test, not a
# silent change to what the wmah-data sink receives.
READ_VERSION_EVENT_FIELDS = {
    "event_type",
    "occurred_at",
    "secret_path",
    "version",
    "operation",
    "is_active_read",
    "outcome",
    "can_decrypt",
}


class FakeRedisWithStream(FakeRedis):
    """FakeRedis that captures xadd entries so the emitted audit fields can be asserted."""

    def __init__(self, *args: object, **kwargs: object) -> None:
        super().__init__(*args, **kwargs)  # type: ignore[arg-type]
        self.stream: list[dict[str, str]] = []

    async def xadd(self, key: str, fields: dict[str, str]) -> str:
        self.stream.append({"_stream": key, **fields})
        return f"{len(self.stream)}-0"


class FakeRedisWhoseXaddFails(FakeRedisWithStream):
    """The failover shape: reads still succeed, the stream write is refused."""

    async def xadd(self, key: str, fields: dict[str, str]) -> str:
        raise ReadOnlyError("You can't write against a read only replica.")


def _events(redis: FakeRedisWithStream, event_type: str | None = None) -> list[dict[str, str]]:
    return [e for e in redis.stream if event_type is None or e["event_type"] == event_type]


async def _seed(state: SharedRedisState) -> None:
    """rv_v1 written and active, rv_v2 written and inactive."""
    store = RuntimeVaultStore(FakeRedis(state), key_prefix="wmah", master_key=RAW_MASTER_KEY)
    await store.write_secret(
        path=PATH, value=SECRET_V1, env="prod", service="wm-lag",
        secret_name="DATABASE_URL", version="rv_v1", activate=True,
    )
    await store.write_secret(
        path=PATH, value=SECRET_V2, env="prod", service="wm-lag",
        secret_name="DATABASE_URL", version="rv_v2",
    )


def _seeded_state() -> SharedRedisState:
    state = SharedRedisState()
    asyncio.run(_seed(state))
    return state


# --- success: one reveal is exactly one authorized event ----------------------------


def test_reveal_records_exactly_one_authorized_event_and_returns_the_value() -> None:
    redis = FakeRedisWithStream(_seeded_state())
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)

    resolved = asyncio.run(store.reveal_version(PATH, "rv_v1", actor=ACTOR, reason=REASON))

    assert resolved.value == SECRET_V1
    assert resolved.version == "rv_v1"
    assert resolved.is_active is True
    # Exactly one entry in the whole stream — not merely one read_access — so neither a
    # post-read ok event nor any other side event can hide beside the authorized one.
    assert len(redis.stream) == 1, redis.stream
    entry = redis.stream[0]
    assert entry["event_type"] == "read_access"
    assert entry["operation"] == "reveal"
    assert entry["outcome"] == "authorized"
    assert entry["actor"] == ACTOR
    assert entry["reason"] == REASON
    assert entry["secret_path"] == PATH
    assert entry["version"] == "rv_v1"
    assert entry["is_active_read"] == "true"
    assert entry["can_decrypt"] == "true"
    assert set(entry) == {
        "_stream", "event_type", "occurred_at", "secret_path", "version", "operation",
        "is_active_read", "actor", "reason", "outcome", "can_decrypt",
    }
    assert not [e for e in redis.stream if e.get("outcome") == "ok"]


def test_reveal_without_a_version_reveals_the_active_one() -> None:
    redis = FakeRedisWithStream(_seeded_state())
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)

    resolved = asyncio.run(store.reveal_version(PATH, actor=ACTOR, reason=REASON))

    assert resolved.value == SECRET_V1
    assert [e["version"] for e in redis.stream] == ["rv_v1"]


def test_reveal_of_an_inactive_version_is_recorded_as_such() -> None:
    redis = FakeRedisWithStream(_seeded_state())
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)

    resolved = asyncio.run(store.reveal_version(PATH, "rv_v2", actor=ACTOR, reason=REASON))

    assert resolved.value == SECRET_V2
    assert resolved.is_active is False
    assert len(redis.stream) == 1
    assert redis.stream[0]["version"] == "rv_v2"
    assert redis.stream[0]["is_active_read"] == "false"


def test_reveal_carries_the_store_provenance_and_principal() -> None:
    redis = FakeRedisWithStream(_seeded_state())
    store = RuntimeVaultStore(
        redis, key_prefix="wmah", master_key=RAW_MASTER_KEY,
        provenance="admin_ui", principal="rv_admin",
    )

    asyncio.run(store.reveal_version(PATH, "rv_v1", actor=ACTOR, reason=REASON))

    assert redis.stream[0]["provenance"] == "admin_ui"
    assert redis.stream[0]["principal"] == "rv_admin"


def test_reveal_strips_actor_and_reason_and_accepts_a_reason_at_the_limit() -> None:
    redis = FakeRedisWithStream(_seeded_state())
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)
    at_limit = "r" * REVEAL_REASON_MAX_LENGTH

    asyncio.run(store.reveal_version(PATH, "rv_v1", actor=f"  {ACTOR} ", reason=f" {at_limit}  "))

    assert redis.stream[0]["actor"] == ACTOR
    assert redis.stream[0]["reason"] == at_limit


# --- NotFound: nothing recorded, nothing returned -----------------------------------


def _drop_active_version_hash(state: SharedRedisState) -> None:
    store = RuntimeVaultStore(FakeRedis(state), key_prefix="wmah")
    del state.hashes[store.version_key(PATH, "rv_v1")]


def _drop_activation(state: SharedRedisState) -> None:
    store = RuntimeVaultStore(FakeRedis(state), key_prefix="wmah")
    del state.hashes[store.activation_key(PATH)]


@pytest.mark.parametrize(
    ("path", "version", "mutate_state"),
    [
        ("prod/wm-lag/NEVER_WRITTEN", "rv_v1", None),
        ("prod/wm-lag/NEVER_WRITTEN", None, None),
        (PATH, "rv_missing", None),
        (PATH, None, _drop_activation),
        (PATH, None, _drop_active_version_hash),
    ],
    ids=[
        "unknown-path-with-version",
        "unknown-path-active",
        "unknown-version",
        "no-activation",
        "activation-points-at-a-missing-version",
    ],
)
def test_reveal_of_something_absent_records_nothing(path, version, mutate_state) -> None:
    """A row naming a version that does not exist is worse than no row: the ops console
    counts the path/version of every non-permission_denied event as evidence it exists."""
    state = _seeded_state()
    if mutate_state is not None:
        mutate_state(state)
    redis = FakeRedisWithStream(state)
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)

    with pytest.raises(RuntimeVaultNotFoundError):
        asyncio.run(store.reveal_version(path, version, actor=ACTOR, reason=REASON))

    assert redis.stream == []


# --- strict emit: every way the record can fail to land withholds the value ----------


def _store_without_xadd(state: SharedRedisState, _monkeypatch: pytest.MonkeyPatch):
    redis = FakeRedis(state)  # the base fake has no xadd at all
    return redis, RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)


def _store_rejecting_reason(state: SharedRedisState, monkeypatch: pytest.MonkeyPatch):
    # The reveal path passes only allowlisted names today, so a rejection is produced the
    # one way it could arise in practice: the allowlist losing a name the path relies on.
    monkeypatch.setattr(
        store_module,
        "_AUDIT_STREAM_ALLOWED_FIELDS",
        store_module._AUDIT_STREAM_ALLOWED_FIELDS - {"reason"},
    )
    redis = FakeRedisWithStream(state)
    return redis, RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)


def _store_whose_xadd_raises(state: SharedRedisState, _monkeypatch: pytest.MonkeyPatch):
    redis = FakeRedisWhoseXaddFails(state)
    return redis, RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)


@pytest.mark.parametrize(
    "make_store",
    [_store_without_xadd, _store_rejecting_reason, _store_whose_xadd_raises],
    ids=["no-xadd", "field-rejected", "xadd-raises"],
)
def test_reveal_withholds_the_value_when_the_audit_record_does_not_land(
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
    make_store,
) -> None:
    caplog.set_level(logging.DEBUG, logger="wm_runtime_vault")
    redis, store = make_store(_seeded_state(), monkeypatch)

    with pytest.raises(RuntimeVaultAuditError) as excinfo:
        asyncio.run(store.reveal_version(PATH, "rv_v1", actor=ACTOR, reason=REASON))

    assert excinfo.value.event_type == "read_access"
    # Nothing partial was written either: a stream that holds an entry minus the field
    # that failed is the best-effort emitter's behavior, not this one's.
    assert getattr(redis, "stream", []) == []
    # The authorization is logged only once the record has landed.
    assert "runtime_vault_reveal_authorized" not in [r.msg for r in caplog.records]
    for text in (str(excinfo.value), repr(excinfo.value), caplog.text):
        assert SECRET_V1 not in text
        assert REASON not in text


def test_xadd_failure_is_chained_and_logged_by_class_only(
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.ERROR, logger="wm_runtime_vault.audit")
    redis = FakeRedisWhoseXaddFails(_seeded_state())
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)

    with pytest.raises(RuntimeVaultAuditError) as excinfo:
        asyncio.run(store.reveal_version(PATH, "rv_v1", actor=ACTOR, reason=REASON))

    assert isinstance(excinfo.value.__cause__, ReadOnlyError)
    failure = [r for r in caplog.records if r.msg == "runtime_vault_audit_emit_failure"]
    assert len(failure) == 1
    assert failure[0].runtime_vault_error_class == "ReadOnlyError"


def test_rejected_field_is_named_but_its_value_is_not_logged(
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    caplog.set_level(logging.ERROR, logger="wm_runtime_vault.audit")
    _redis, store = _store_rejecting_reason(_seeded_state(), monkeypatch)

    with pytest.raises(RuntimeVaultAuditError, match="'reason' is not allowlisted"):
        asyncio.run(store.reveal_version(PATH, "rv_v1", actor=ACTOR, reason=REASON))

    rejected = [r for r in caplog.records if r.msg == "runtime_vault_audit_field_rejected"]
    assert [r.runtime_vault_audit_rejected_field for r in rejected] == ["reason"]
    assert REASON not in caplog.text


def test_the_audit_record_is_attempted_before_any_decrypt() -> None:
    """Order, observed without instrumenting the code: with a wrong master key AND a
    failing stream, a decrypt that ran first would surface as RuntimeVaultCryptoError
    (and a decrypt_failure event); the record running first surfaces as the audit error."""
    redis = FakeRedisWhoseXaddFails(_seeded_state())
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=OTHER_MASTER_KEY)

    with pytest.raises(RuntimeVaultAuditError):
        asyncio.run(store.reveal_version(PATH, "rv_v1", actor=ACTOR, reason=REASON))


# --- decrypt failure after authorization --------------------------------------------


def test_decrypt_failure_follows_the_authorized_event() -> None:
    redis = FakeRedisWithStream(_seeded_state())
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=OTHER_MASTER_KEY)

    with pytest.raises(RuntimeVaultCryptoError):
        asyncio.run(store.reveal_version(PATH, "rv_v1", actor=ACTOR, reason=REASON))

    assert [(e["event_type"], e["outcome"]) for e in redis.stream] == [
        ("read_access", "authorized"),
        ("decrypt_failure", "decrypt_failed"),
    ]
    failure = redis.stream[1]
    assert failure["operation"] == "reveal"
    assert failure["actor"] == ACTOR
    assert failure["version"] == "rv_v1"
    assert "reason" not in failure


def test_integrity_failure_is_recorded_without_an_authorization() -> None:
    """The record fails its AAD check during step 1, so nothing was ever authorized."""
    state = _seeded_state()
    redis = FakeRedisWithStream(state)
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)
    tamper_envelope_service(redis, store.version_key(PATH, "rv_v1"), "other-service")

    with pytest.raises(RuntimeVaultCryptoError):
        asyncio.run(store.reveal_version(PATH, "rv_v1", actor=ACTOR, reason=REASON))

    assert [e["event_type"] for e in redis.stream] == ["decrypt_failure"]
    assert redis.stream[0]["actor"] == ACTOR


# --- guards that run before anything is touched -------------------------------------


@pytest.mark.parametrize("path", [PATH, "prod/wm-lag/NEVER_WRITTEN"], ids=["existing", "absent"])
def test_reveal_without_a_master_key_names_the_key_and_records_nothing(path: str) -> None:
    redis = FakeRedisWithStream(_seeded_state())
    store = RuntimeVaultStore(redis, key_prefix="wmah")

    with pytest.raises(RuntimeVaultMasterKeyRequiredError) as excinfo:
        asyncio.run(store.reveal_version(path, actor=ACTOR, reason=REASON))

    assert excinfo.value.operation == "reveal"
    assert redis.stream == []


@pytest.mark.parametrize(
    ("actor", "reason", "message"),
    [
        (ACTOR, "", "reason is required"),
        (ACTOR, "   \n\t", "reason is required"),
        (ACTOR, "x" * (REVEAL_REASON_MAX_LENGTH + 1), "at most"),
        ("", REASON, "actor is required"),
        ("   ", REASON, "actor is required"),
    ],
    ids=["empty-reason", "blank-reason", "long-reason", "empty-actor", "blank-actor"],
)
def test_reveal_rejects_a_missing_actor_or_an_unusable_reason(
    actor: str, reason: str, message: str
) -> None:
    redis = FakeRedisWithStream(_seeded_state())
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)

    with pytest.raises(ValueError, match=message) as excinfo:
        asyncio.run(store.reveal_version(PATH, "rv_v1", actor=actor, reason=reason))

    assert redis.stream == []
    if reason.strip():
        assert reason not in str(excinfo.value), "a rejected reason must not be echoed"


def test_denied_reveal_is_recorded_under_reveal_with_the_actor() -> None:
    redis = FakeRedisWithStream(
        _seeded_state(), readable_prefixes=("prod/wm-lag/",), writable_prefixes=()
    )
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)

    with pytest.raises(RuntimeVaultPermissionError) as excinfo:
        asyncio.run(
            store.reveal_version(OTHER_SERVICE_PATH, "rv_v1", actor=ACTOR, reason=REASON)
        )

    assert excinfo.value.operation == "reveal"
    assert len(redis.stream) == 1
    denied = redis.stream[0]
    assert denied["event_type"] == "permission_denied"
    assert denied["operation"] == "reveal"
    assert denied["actor"] == ACTOR
    assert denied["secret_path"] == OTHER_SERVICE_PATH
    assert "reason" not in denied


# --- read_version / read_latest: the runner and CLI path stays as it was -------------


@pytest.mark.parametrize("read", ["read_version", "read_latest"])
def test_read_paths_still_emit_the_post_read_ok_event_unchanged(read: str) -> None:
    redis = FakeRedisWithStream(_seeded_state())
    store = RuntimeVaultStore(redis, key_prefix="wmah", master_key=RAW_MASTER_KEY)

    if read == "read_version":
        resolved = asyncio.run(store.read_version(PATH, "rv_v1"))
    else:
        resolved = asyncio.run(store.read_latest(PATH))

    assert resolved.value == SECRET_V1
    assert len(redis.stream) == 1
    entry = {k: v for k, v in redis.stream[0].items() if k != "_stream"}
    assert entry["event_type"] == "read_access"
    assert entry["operation"] == "read"
    assert entry["outcome"] == "ok"
    assert set(entry) == READ_VERSION_EVENT_FIELDS


def test_read_version_still_succeeds_without_a_stream() -> None:
    """The best-effort policy is the runner's, and reveal's strictness must not leak into
    it: a client with no xadd still reads."""
    store = RuntimeVaultStore(FakeRedis(_seeded_state()), key_prefix="wmah", master_key=RAW_MASTER_KEY)

    assert asyncio.run(store.read_version(PATH, "rv_v1")).value == SECRET_V1


# --- the returned object -------------------------------------------------------------


def test_resolved_secret_repr_omits_the_value_but_asdict_keeps_it() -> None:
    store = RuntimeVaultStore(
        FakeRedisWithStream(_seeded_state()), key_prefix="wmah", master_key=RAW_MASTER_KEY
    )
    resolved = asyncio.run(store.reveal_version(PATH, "rv_v1", actor=ACTOR, reason=REASON))

    assert SECRET_V1 not in repr(resolved)
    assert SECRET_V1 not in str(resolved)
    assert "rv_v1" in repr(resolved)
    # `wmah-secret get` serializes with asdict(); hiding the value from repr must not
    # hide it from the one output that is meant to carry it.
    assert asdict(resolved)["value"] == SECRET_V1
