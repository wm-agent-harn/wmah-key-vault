from __future__ import annotations

from pathlib import Path

from wm_runtime_vault.cli_admin import build_parser as build_admin_parser
from wm_runtime_vault.cli_run import build_parser as build_run_parser
from wm_runtime_vault.cli_vault import build_parser as build_vault_parser
from wm_runtime_vault.manifest import load_runtime_vault_manifest


ROOT = Path(__file__).resolve().parents[2]

EXAMPLE_MANIFEST = ROOT / "examples" / "minimal.manifest.yaml"


def _flattened_help(parser: object) -> str:
    """argparse rewraps help at render width, so collapse whitespace before matching."""
    return " ".join(parser.format_help().split())  # type: ignore[attr-defined]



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


def test_vault_init_help_matches_dev_key_behavior() -> None:
    """`wmah-vault init` claimed the dev key was 'never accepted' by the shared
    binaries, while `wmah-secret --dev-key` loads it — README:14-16 was the
    accurate description. Pin the corrected wording (kv#55)."""
    help_text = _flattened_help(build_vault_parser())
    assert "never accepted by wmah-secret" not in help_text
    assert "load this key only with an explicit dev opt-in" in help_text
    assert "--dev-key" in help_text
    assert "never be used in production" in help_text


def test_readme_quickstart_reaches_first_secret_and_bootstrap() -> None:
    """A new team member must reach write -> activate -> get -> bootstrap from the
    README alone, including the two steps only error messages used to teach: the
    three-segment path rule and the required `activate` after `write` (kv#56)."""
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    assert "## Quickstart (local dev)" in readme
    assert "uv sync" in readme
    assert "wmah-vault init" in readme
    assert "redis:7-alpine" in readme
    assert "env/service/secret_name" in readme
    assert "write dev/wmah-demo/DEMO_TOKEN --value-env DEMO_TOKEN --version v1" in readme
    assert "`write` alone is not enough" in readme
    assert "activate dev/wmah-demo/DEMO_TOKEN --version v1" in readme
    assert "## Bootstrap runner prerequisites" in readme
    for runner_env_var in (
        "WM_RUNTIME_VAULT_RUNNER_PROVENANCE",
        "WM_RUNTIME_VAULT_GATEWAY_BOOTSTRAP_REDIS_PRINCIPAL",
        "WM_RUNTIME_VAULT_BATCH_BOOTSTRAP_REDIS_PRINCIPAL",
    ):
        assert runner_env_var in readme
    assert "gateway_bootstrap" in readme
    assert "batch_bootstrap" in readme


def test_redis_key_prefix_and_manifest_format_are_documented_here() -> None:
    """Both were discoverable only from the sibling infra repo: the required
    `--redis-key-prefix` had no help string, and no manifest example existed in
    the repo that owns the CLI (kv#57)."""
    for parser in (build_admin_parser(), build_run_parser()):
        prefix_help = _flattened_help(parser)
        assert "Redis key namespace for this vault" in prefix_help
        # A mismatched prefix is silent, not an error — the failure mode that
        # motivated documenting the flag at all.
        assert "reads back as an empty vault" in prefix_help
        assert "Canonical deployed value: wmah" in prefix_help

    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    assert "## Redis key prefix" in readme
    assert "The canonical deployed value is `wmah`" in readme
    assert "wmah-infra/docs/operations/grafana-deploy.md" in readme
    assert "## Manifest format" in readme
    assert "examples/minimal.manifest.yaml" in readme
    assert "wmah-infra/manifests/lag.manifest.yaml" in readme

    # The shipped example must stay loadable — this is what `wmah-secret env
    # validate` runs, so a broken example cannot pass review unnoticed.
    manifest = load_runtime_vault_manifest(str(EXAMPLE_MANIFEST))
    bindings = {binding.env_var: binding for binding in manifest.bindings}
    assert bindings["DEMO_TOKEN"].path == "dev/wmah-demo/DEMO_TOKEN"
    assert bindings["DEMO_TOKEN"].required is True
    assert bindings["DEMO_TOKEN"].version is None
    assert bindings["DEMO_OPTIONAL_TOKEN"].required is False
    assert bindings["DEMO_PINNED_TOKEN"].version == "v1"
    # The removal example is pinned like the other three: it is the only executable
    # documentation of the syntax, so a rename that left the README prose intact would
    # otherwise ship a manifest teaching a keyword the loader no longer accepts.
    assert bindings["DEMO_INHERITED_TOKEN"].remove is True
    assert bindings["DEMO_INHERITED_TOKEN"].path is None
