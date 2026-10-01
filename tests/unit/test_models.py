from __future__ import annotations

from dataclasses import asdict

import pytest

from wm_runtime_vault.models import RuntimeVaultAad, RuntimeVaultEnvelope, RuntimeVaultResolvedSecret


def test_runtime_vault_aad_round_trip_requires_all_fields() -> None:
    aad = RuntimeVaultAad(
        env="prod",
        service="wm-lag",
        secret_name="DATABASE_URL",
        version="rv_20260627_v1",
        key_id="runtime-vault-primary",
    )
    assert RuntimeVaultAad.from_dict(aad.as_dict()) == aad

    with pytest.raises(ValueError, match="runtime vault aad missing fields"):
        RuntimeVaultAad.from_dict({"env": "prod", "service": "wm-lag"})



def test_runtime_vault_envelope_requires_object_aad() -> None:
    envelope = RuntimeVaultEnvelope(
        schema_version=1,
        alg="AES-256-GCM",
        key_id="runtime-vault-primary",
        nonce="abc",
        ciphertext="def",
        aad={
            "env": "prod",
            "service": "wm-lag",
            "secret_name": "DATABASE_URL",
            "version": "rv_20260627_v1",
            "key_id": "runtime-vault-primary",
        },
        created_at="2026-06-27T00:00:00Z",
    )
    assert RuntimeVaultEnvelope.from_dict(envelope.as_dict()) == envelope

    with pytest.raises(ValueError, match="aad must be an object"):
        RuntimeVaultEnvelope.from_dict({"aad": "bad"})



def test_resolved_secret_repr_never_contains_the_value() -> None:
    secret = RuntimeVaultResolvedSecret(
        path="prod/wm-lag/DATABASE_URL",
        version="rv_20260627_v1",
        value="postgres://user:REPRpw@db/prod",
        key_id="runtime-vault-primary",
        created_at="2026-06-27T00:00:00Z",
        activated_at=None,
        activated_by=None,
        env="prod",
        service="wm-lag",
        secret_name="DATABASE_URL",
        is_active=True,
    )
    assert "REPRpw" not in repr(secret)
    assert "REPRpw" not in f"{secret}"
    assert "value=" not in repr(secret)
    assert "rv_20260627_v1" in repr(secret)
    # repr=False is display-only: equality and asdict() (the CLI's `get` output) keep it.
    assert asdict(secret)["value"] == "postgres://user:REPRpw@db/prod"
