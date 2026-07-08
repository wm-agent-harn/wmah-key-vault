from __future__ import annotations

from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]



def test_key_vault_readme_states_shared_boundary() -> None:
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    assert "shared operational infrastructure for WMAH services" in readme
    assert "not owned by `wmah-llm-auth-gateway`" in readme
    assert "wm-secret" in readme
    assert "wm-secret-run" in readme
    assert "external bootstrap" in readme
    assert "Phase 1 implemented surface" in readme
    assert "must not host\nkey-vault API, UI, auth, or startup bootstrap behavior in-process" in readme
    assert "EVALSHA-only" in readme
    assert "WM_RUNTIME_VAULT_RUNNER_PROVENANCE" in readme
    assert "ACL WHOAMI" in readme
    assert "application-enforced" in readme


def test_key_vault_readme_states_phase_2a_rbac_contract() -> None:
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    # Enforcement model: Redis ACL is the boundary; the store never self-authorizes.
    assert "path-scoped RBAC" in readme
    assert "The authorization boundary is Redis itself" in readme
    assert "authorization-agnostic" in readme
    # Auditor cannot read plaintext — enforced by master-key absence, not an app check.
    assert "auditor" in readme
    assert "cannot decrypt" in readme
    # Shared-key / listing contract (AC4): scoped principals cannot enumerate.
    assert "physically cannot enumerate" in readme
    assert "runtime_vault_permission_denied" in readme
    assert "observability, not the authorization boundary" in readme
    # Provisioning model: server-global ACL users, collision-safe namespace.
    assert "server-global" in readme
    assert "wmah_rv_" in readme
    # Master key is the one out-of-vault exception.
    assert "out-of-vault" in readme
