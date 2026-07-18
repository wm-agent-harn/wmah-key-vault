from __future__ import annotations

from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]



def test_key_vault_readme_states_shared_boundary() -> None:
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    assert "shared operational infrastructure for WMAH services" in readme
    assert "not owned by `wmah-llm-auth-gateway`" in readme
    assert "wmah-secret" in readme
    assert "wmah-secret-run" in readme
    assert "wmah-vault" in readme
    assert "`wm-secret` / `wm-secret-run` / `wm-vault`" in readme
    assert "external bootstrap" in readme
    assert "Phase 1 implemented surface" in readme
    assert "must not host\nkey-vault API, UI, auth, or startup bootstrap behavior in-process" in readme
    assert "EVALSHA-only" in readme
    assert "WM_RUNTIME_VAULT_RUNNER_PROVENANCE" in readme
    assert "ACL WHOAMI" in readme
    assert "application-enforced" in readme
