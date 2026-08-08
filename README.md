# WMAH Key Vault

`wmah-key-vault` is shared operational infrastructure for WMAH services.
It is not owned by `wmah-llm-auth-gateway` and it is not a LAG-adjacent runtime feature.

## Phase 1 boundary

Phase 1 delivers two shared binaries from this project:

- `wmah-secret`: privileged admin/control-plane CLI
- `wmah-secret-run`: constrained bootstrap exec CLI

A third entry point, `wmah-vault`, is a dev-only helper rather than a shared
binary: `wmah-vault init` generates the local development master key under
`~/.wmah-key-vault/`, which the shared binaries load only with an explicit dev
opt-in and never in production.

The legacy `wm-secret` / `wm-secret-run` / `wm-vault` command names remain
installed as aliases of the same entry points until downstream references
(systemd units, runbooks) migrate to the `wmah-*` names; alias removal is
tracked as a separate follow-up.

The Phase 1 key-vault surface stays outside consuming services.
`wmah-llm-auth-gateway` remains an env-only consumer and must not host
key-vault API, UI, auth, or startup bootstrap behavior in-process.

## Phase 1 implemented surface

Current Phase 1 implementation in this project now includes:

- `wmah-secret` for privileged control-plane operations — `write` / `activate` / `get` / `list` / `delete` / `inspect`, plus `env validate` / `env check` for static and resolve-time manifest env-contract validation
- `wmah-secret-run` for external bootstrap exec only
- Redis-backed encrypted key-vault storage with a dedicated `runtime_vault` namespace
- manifest-driven active-only bootstrap resolution and fail-closed runner behavior
- privileged mutations are pinned to approved Lua scripts and executed through an EVALSHA-only admin path
- `wmah-secret-run` requires host-owned `WM_RUNTIME_VAULT_RUNNER_PROVENANCE` (`gateway_bootstrap` or `batch_bootstrap`) and verifies `ACL WHOAMI` before manifest load
- Redis ACLs constrain command/key-family scope, while approved Lua SHA exactness stays application-enforced
- metadata-only commands (`list` / `inspect`) run without a master key, so read-only
  visibility can be granted without the ability to decrypt any secret
- focused unit / integration / security coverage for the current Phase 1 surface

## Metadata reads without a master key

`list` and `inspect` never decrypt — they return paths, versions, and activation
state only. Both therefore run when no master-key source is supplied, which lets an
operator be given visibility into *what* the vault holds without the ability to
reveal any value. Every other command that reaches the vault (`get`, `write`,
`activate`, `delete`, and `env check`) still requires a key and fails naming the
command when one is absent.

`env validate` is keyless for a different reason: it only parses a manifest file and
never opens a Redis connection at all.

`env check` is key-gated because it resolves each binding all the way through
decryption in order to distinguish a corrupt envelope from a missing one.

Three consequences are deliberate:

- **Path names are visible to a metadata-only reader.** The existence of a secret,
  its name, and its activation history are disclosed; only values are protected.
  This assumes no secret is named in a way that is itself sensitive.
- **A missing key is never reported as a decryption failure.** The two are distinct
  events, and conflating them would send an operator looking for a corrupt secret
  that does not exist.
- **Read-only is enforced by the store, not only by the CLI.** `activate` and `delete`
  move pointers without decrypting, so nothing cryptographic prevents a keyless caller
  from performing them — a keyless `RuntimeVaultStore` refuses them anyway. This is the
  one guard here that is policy rather than necessity, and it exists so that "no master
  key" can be read as "read-only" from either entry point. The CLI has always rejected
  those commands without a key source; the store now agrees, instead of leaving a
  library caller to learn the difference from a comment.

The audit stream records `can_decrypt` on every event, so a metadata-only reader and
a key-bearing operator are distinguishable after the fact. Both metadata commands emit
one `read_access` each — `list` with `operation=list`, `inspect` with `operation=inspect`
— so neither disclosure is silent. That symmetry was missing until #47: only `list_paths`
emitted, which left the *larger* disclosure unrecorded, since `inspect` returns every
version of a path plus its `key_id`, `created_at`, and activation history.

## Crown-jewel secrets are vault-managed

The goal of this component is to centralize environment-variable secret
management in one encrypted store. The gateway crown jewels
(`LAG_PROVIDER_API_KEY`, `LAG_SECRET_PEPPER`, `LAG_ADMIN_TOKEN`) are therefore
managed like any other vault secret — encrypted at rest and injected via
`wmah-secret-run` — rather than excluded from the vault and injected separately.

This consolidates all application env-var secrets under a single host/operator
trust boundary; the vault's protection is encryption-at-rest plus master-key and
Redis access, not per-service access isolation. Only execute-environment
variables that could hijack the exec'd process stay excluded from vault
injection: `PATH`, `PYTHONHOME`, `PYTHONPATH`, the inherited-FD variable, and the
`LD_*` / `DYLD_*` prefixes.

The master key is provisioned out-of-band and is the one secret that stays
out-of-vault — a vault cannot encrypt its own root key.

## Redis endpoint selection (2-node HA)

Both `wmah-secret` and `wmah-secret-run` accept `--redis-url` more than once. The
infra contract runs Redis as a 2-node HA pair that external clients reach in
standalone mode, so the application must determine the current master:

- A single `--redis-url` is probed with the same short timeout. A confirmed
  `replica`/`slave` fails loud before any vault operation, preventing reads from
  succeeding while their Redis Stream audit writes are silently dropped. If the
  role probe itself fails or returns an unknown role, the client logs a warning and
  continues for compatibility with endpoints whose ACL does not expose role data.
- Two or more `--redis-url` candidates are each probed with `ROLE` (falling back
  to `INFO replication` when `ROLE` is unavailable); the one reporting `master`
  is selected and every other candidate connection is closed.
- Zero masters (all replicas or unreachable) or two-plus masters (a split-brain
  symptom) fail closed with a per-candidate report. Probe output masks credentials
  in every URL.

When the flag is omitted entirely, both CLIs fall back to the
`WM_RUNTIME_VAULT_REDIS_URL` environment variable (whitespace-separated for
multiple candidates). A Redis URL carries its password, and CLI arguments are
world-readable on a shared host via `/proc/<pid>/cmdline` — the env fallback
keeps that credential out of process argv, the same way `--value-env` /
`--value-stdin` already keep secret values out of argv. An explicit
`--redis-url` flag always takes precedence over the environment; when neither
is supplied the CLIs fail with the same errors as before.

Repeated identical `--redis-url` values are de-duplicated so an operator typo
never reads as a second master. The probe timeout defaults to 2 seconds and can
be tuned via `WM_RUNTIME_VAULT_REDIS_PROBE_TIMEOUT_SECONDS`; non-numeric,
non-positive, or non-finite overrides are rejected with a warning (and fall back
to the default), and an absurd value is clamped to a 60-second ceiling so the
probe can never become an unbounded wait.
