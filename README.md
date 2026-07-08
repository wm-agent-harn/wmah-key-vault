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

## Phase 2a boundary — path-scoped RBAC

Phase 2a adds path-scoped role-based access control for runtime secrets.
The authorization boundary is Redis itself, enforced by per-principal ACL
key-pattern scoping; the store is authorization-agnostic and never consults
`ACL WHOAMI` to make an authorization decision. This datastore-level isolation
survives an application or store bypass — the exact threat an in-process check
cannot cover.

### Roles

Phase 2a defines three roles, each realized as a distinct Redis ACL user scoped by key pattern:

- **runtime-read** (one per service): granted
  `~{prefix}:runtime_vault:secret:{env}%2F{service}%2F* +@connection +@read +acl|whoami`.
  Reads and injects only its own service's active secrets through `wm-secret-run`.
  Holds a master key to decrypt at bootstrap. Cannot write, activate, delete, or
  enumerate other services.
- **admin**: granted `~{prefix}:runtime_vault:* +@all`. Full control-plane —
  write / activate / delete / get / list / inspect anywhere — through `wm-secret`.
  The `:*` grant (not just `:secret:*`) is required because the write and delete
  Lua scripts touch the shared path index.
- **auditor**: granted `~{prefix}:runtime_vault:* +@connection +@read +acl|whoami`
  (no `@write`, no `@scripting`). Lists and inspects metadata and audit events
  across services but **cannot decrypt**: the auditor is given no usable master
  key — a non-decrypting placeholder — so `get` fails closed. That no-plaintext
  property comes from key possession, not from an application check.

### Shared-key / listing contract

The only cross-service enumeration surface is the global path index
(`all_paths_key`, i.e. `{prefix}:runtime_vault:paths`, plus any future prefix
index). It sits outside the `:secret:` namespace, so a per-service runtime-read
grant does not match it and a scoped principal physically cannot enumerate
another service's secret existence. Only admin and auditor grants
(`~{prefix}:runtime_vault:*`) can list. A denied list or read is recorded as a
`runtime_vault_permission_denied` audit event carrying no secret values; that
audit trail is observability, not the authorization boundary.

### Provisioning a new service principal

1. Choose the service path scope `{env}/{service}` and derive the encoded key
   pattern `~{prefix}:runtime_vault:secret:{env}%2F{service}%2F*`. The trailing
   `%2F` keeps the boundary exact — a missing `%2F` would widen the grant to
   sibling services (`{service}-admin`, ...).
2. Create the ACL user at deploy via `aclfile` or `ACL SETUSER`. Redis ACL users
   are server-global, not per-database, so this needs server-admin rights on the
   target Redis instance and a collision-free username; namespace service
   usernames as `wmah_rv_{service}`.
3. Point that service's `wm-secret-run` at a Redis URL authenticated as the new
   user and set the matching `WM_RUNTIME_VAULT_*_BOOTSTRAP_REDIS_PRINCIPAL`, so
   the runner's `ACL WHOAMI` provenance check passes before manifest load.

The master key is provisioned out-of-band and is the one secret that stays
out-of-vault — a vault cannot encrypt its own root key.
