"""Vault admin app (kv#69): an HTTP API over the runtime vault for operators.

Optional: installed with the `admin` extra into its own environment, never into the
runner environment, and run as `python -m wm_runtime_vault.admin`. Nothing in the base
package imports this subpackage, so the runner and the CLIs never load web dependencies.
"""
