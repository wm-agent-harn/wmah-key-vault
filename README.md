# WMAH Key Vault

`wmah-key-vault` is shared operational infrastructure for WMAH services.
It is not owned by `wmah-llm-auth-gateway` and it is not a LAG-adjacent runtime feature.

## Phase 1 boundary

Phase 1 delivers two shared binaries from this project:

- `wm-secret`: privileged admin/control-plane CLI
- `wm-secret-run`: constrained bootstrap exec CLI

The Phase 1 key-vault surface stays outside consuming services.
`wmah-llm-auth-gateway` remains an env-only consumer and must not host
key-vault API, UI, auth, or startup bootstrap behavior in-process.

## Phase 1 implemented surface

Current Phase 1 implementation in this project now includes:

- `wm-secret` for privileged control-plane operations — `write` / `activate` / `get` / `list` / `delete` / `inspect`, plus `env validate` / `env check` for static and resolve-time manifest env-contract validation
- `wm-secret-run` for external bootstrap exec only
- Redis-backed encrypted key-vault storage with a dedicated `runtime_vault` namespace
- manifest-driven active-only bootstrap resolution and fail-closed runner behavior
- privileged mutations are pinned to approved Lua scripts and executed through an EVALSHA-only admin path
- `wm-secret-run` requires host-owned `WM_RUNTIME_VAULT_RUNNER_PROVENANCE` (`gateway_bootstrap` or `batch_bootstrap`) and verifies `ACL WHOAMI` before manifest load
- Redis ACLs constrain command/key-family scope, while approved Lua SHA exactness stays application-enforced
- focused unit / integration / security coverage for the current Phase 1 surface

## Crown-jewel secrets are vault-managed

The goal of this component is to centralize environment-variable secret
management in one encrypted store. The gateway crown jewels
(`LAG_PROVIDER_API_KEY`, `LAG_SECRET_PEPPER`, `LAG_ADMIN_TOKEN`) are therefore
managed like any other vault secret — encrypted at rest and injected via
`wm-secret-run` — rather than excluded from the vault and injected separately.

This consolidates all application env-var secrets under a single host/operator
trust boundary; the vault's protection is encryption-at-rest plus master-key and
Redis access, not per-service access isolation. Only execute-environment
variables that could hijack the exec'd process stay excluded from vault
injection: `PATH`, `PYTHONHOME`, `PYTHONPATH`, the inherited-FD variable, and the
`LD_*` / `DYLD_*` prefixes.

The master key is provisioned out-of-band and is the one secret that stays
out-of-vault — a vault cannot encrypt its own root key.

## Redis endpoint selection (2-node HA)

Both `wm-secret` and `wm-secret-run` accept `--redis-url` more than once. The
infra contract runs Redis as a 2-node HA pair that external clients reach in
standalone mode, so the application must determine the current master:

- A single `--redis-url` connects directly, exactly as before — no probe, no
  behavior change.
- Two or more `--redis-url` candidates are each probed with a short-timeout
  `ROLE` check (falling back to `INFO replication`); the one reporting `master`
  is selected and every other candidate connection is closed.
- Zero masters (all replicas or unreachable) or two-plus masters (a split-brain
  symptom) fail closed with a per-candidate report — a replica is never used, to
  avoid write failures and stale reads. Probe output masks credentials in every
  URL.

Repeated identical `--redis-url` values are de-duplicated so an operator typo
never reads as a second master. The probe timeout defaults to 2 seconds and can
be tuned via `WM_RUNTIME_VAULT_REDIS_PROBE_TIMEOUT_SECONDS`; non-numeric,
non-positive, or non-finite overrides are rejected with a warning (and fall back
to the default), and an absurd value is clamped to a 60-second ceiling so the
probe can never become an unbounded wait.
