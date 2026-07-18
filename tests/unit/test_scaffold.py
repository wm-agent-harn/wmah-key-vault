from __future__ import annotations

from wm_runtime_vault import __version__
from wm_runtime_vault.cli_admin import build_parser as build_admin_parser
from wm_runtime_vault.cli_run import build_parser as build_run_parser


def test_package_scaffold_exposes_expected_metadata() -> None:
    assert __version__ == "0.1.0"


def test_cli_scaffolds_expose_expected_program_names() -> None:
    assert build_admin_parser().prog == "wmah-secret"
    assert build_run_parser().prog == "wmah-secret-run"
