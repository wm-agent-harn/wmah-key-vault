# Runtime Vault

`infra/runtime-vault/` is repo-shared operational infrastructure for `wm-agent-harness`.
It is not owned by `infra/llm-auth-gateway` and it is not a LAG-adjacent runtime feature.

## Phase 1 boundary

Phase 1 delivers two shared binaries from this project:

- `wm-secret`: privileged admin/control-plane CLI
- `wm-secret-run`: constrained bootstrap exec CLI

The Phase 1 runtime-vault surface stays outside consuming services.
`infra/llm-auth-gateway` remains an env-only consumer and must not host
runtime-vault API, UI, auth, or startup bootstrap behavior in-process.

## Phase 1 implemented surface

Current Phase 1 implementation in this project now includes:

- `wm-secret` for privileged write / activate / inspect control-plane operations
- `wm-secret-run` for external bootstrap exec only
- Redis-backed encrypted runtime-vault storage with a dedicated `runtime_vault` namespace
- manifest-driven active-only bootstrap resolution and fail-closed runner behavior
- privileged mutations are pinned to approved Lua scripts and executed through an EVALSHA-only admin path
- `wm-secret-run` requires host-owned `WM_RUNTIME_VAULT_RUNNER_PROVENANCE` (`gateway_bootstrap` or `batch_bootstrap`) and verifies `ACL WHOAMI` before manifest load
- Redis ACLs constrain command/key-family scope, while approved Lua SHA exactness stays application-enforced
- focused unit / integration / security coverage for the current Phase 1 surface
