from __future__ import annotations

from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]



def test_runtime_vault_readme_states_repo_shared_boundary() -> None:
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    assert "repo-shared operational infrastructure" in readme
    assert "not owned by `infra/llm-auth-gateway`" in readme
    assert "wm-secret" in readme
    assert "wm-secret-run" in readme
    assert "external bootstrap" in readme
    assert "Phase 1 implemented surface" in readme
    assert "must not host\nruntime-vault API, UI, auth, or startup bootstrap behavior in-process" in readme
    assert "EVALSHA-only" in readme
    assert "WM_RUNTIME_VAULT_RUNNER_PROVENANCE" in readme
    assert "ACL WHOAMI" in readme
    assert "application-enforced" in readme
