# WMAH Key Vault

`wmah-key-vault` is shared operational infrastructure for WMAH services.
It is not owned by `wmah-llm-auth-gateway` and it is not a LAG-adjacent runtime feature.

## Quickstart (local dev)

Shortest path from a fresh clone to reading a secret back. It uses the dev-only
master key and a throwaway local Redis — none of it is a production procedure.

**1. Install.** Python 3.10+ and [uv](https://docs.astral.sh/uv/) are the
prerequisites; step 3 also uses Docker for its throwaway Redis.

```bash
uv sync
```

**2. Generate the dev master key.** `wmah-vault init` writes 32 random bytes to
`~/.wmah-key-vault/master.key` (mode `0600`). `wmah-secret` and `wmah-secret-run`
load that path only when you opt in, with `--dev-key` or with `--allow-dev-key`
plus `--master-key-file`; it is never a production key source.

```bash
uv run wmah-vault init      # already exists? add --force to replace it
```

**3. Start a local Redis.**

```bash
docker run -d --rm --name wmah-vault-redis -p 6379:6379 redis:7-alpine
export WM_RUNTIME_VAULT_REDIS_URL=redis://127.0.0.1:6379/0
```

Prefer the env var over `--redis-url`: a Redis URL carries its password, and CLI
arguments are world-readable through `/proc/<pid>/cmdline` on a shared host.

**4. Write a secret.** Every vault path is exactly three segments —
`env/service/secret_name`. In `dev/wmah-demo/DEMO_TOKEN` that is `env=dev`,
`service=wmah-demo`, `secret_name=DEMO_TOKEN`; anything with a different segment
count is rejected before Redis is touched.

```bash
DEMO_TOKEN='hello-from-quickstart' uv run wmah-secret \
  --dev-key --redis-key-prefix wmah \
  write dev/wmah-demo/DEMO_TOKEN --value-env DEMO_TOKEN --version v1
```

`--value-env` and `--value-stdin` are the only ways to supply a value, so the
secret itself never lands in argv.

**5. Activate it — `write` alone is not enough.** A freshly written version is
stored but inactive, and `get` resolves the *active* version, so `get` fails with
exit 1 until you activate. That failure does not mean the write failed; `inspect`
is the command that tells the two apart, because it shows the version present
with no activation pointing at it:

```bash
uv run wmah-secret --dev-key --redis-key-prefix wmah get dev/wmah-demo/DEMO_TOKEN
# fails, exit 1 — the version is stored, nothing points at it yet

uv run wmah-secret --redis-key-prefix wmah inspect dev/wmah-demo/DEMO_TOKEN
# "activation": null, versions: [{ "version": "v1", "is_active": false }]

uv run wmah-secret --dev-key --redis-key-prefix wmah \
  activate dev/wmah-demo/DEMO_TOKEN --version v1

uv run wmah-secret --dev-key --redis-key-prefix wmah get dev/wmah-demo/DEMO_TOKEN
# "value": "hello-from-quickstart"
```

`write --activate` does both in one step. The two-step form exists so a new
version can be staged and cut over separately.

**6. Inject it into a process.** `wmah-secret-run` resolves a manifest and execs
your command with the secrets in its environment. It additionally requires the
host-owned variables described under
[Bootstrap runner prerequisites](#bootstrap-runner-prerequisites):

```bash
WM_RUNTIME_VAULT_RUNNER_PROVENANCE=batch_bootstrap \
WM_RUNTIME_VAULT_BATCH_BOOTSTRAP_REDIS_PRINCIPAL=default \
uv run wmah-secret-run --dev-key --redis-key-prefix wmah \
  --manifest examples/minimal.manifest.yaml -- printenv DEMO_TOKEN
# hello-from-quickstart
```

**7. Tear down.**

```bash
docker rm -f wmah-vault-redis
```

## Redis key prefix

`--redis-key-prefix` names the Redis namespace this vault occupies: secret
versions, activation pointers, and the audit stream are all written beneath it
(`<prefix>:runtime_vault:…` and `<prefix>:vault:audit:stream`). There is no
default — `wmah-secret-run` declares the flag `required`, and `wmah-secret`
rejects every vault-touching command without it.

**The canonical deployed value is `wmah`.** A reader and a writer that disagree
on the prefix neither collide nor error; they address different namespaces, so a
wrong prefix surfaces as an *empty vault* rather than a failure:

```bash
uv run wmah-secret --redis-key-prefix wmah        list dev/wmah-demo   # ["dev/wmah-demo/DEMO_TOKEN"]
uv run wmah-secret --redis-key-prefix wrongprefix list dev/wmah-demo   # []   (exit 0)
```

The deployment-side pin and its rationale live in the sibling infra runbook,
`wmah-infra/docs/operations/grafana-deploy.md` (§3 "Seed the vault secrets"),
where `PREFIX=wmah` is pinned so a drifted shell cannot write into a namespace
the service never reads.

## Manifest format

`wmah-secret-run --manifest` takes a YAML file mapping process env vars to vault
paths. It carries no secret values. A minimal runnable example ships at
[`examples/minimal.manifest.yaml`](examples/minimal.manifest.yaml):

```yaml
# Shorthand: required binding that follows the active version.
DEMO_TOKEN: dev/wmah-demo/DEMO_TOKEN

# Mapping form — `required: false` lets a binding land before its secret does;
# an unresolvable optional binding is skipped instead of failing the bootstrap.
DEMO_OPTIONAL_TOKEN:
  path: dev/wmah-demo/DEMO_OPTIONAL_TOKEN
  required: false

# Mapping form with `version` — pin one exact version instead of following the
# activation pointer.
DEMO_PINNED_TOKEN:
  path: dev/wmah-demo/DEMO_TOKEN
  version: v1

# Removal form — take an inherited variable away from the child. The key is
# absent from the child environment, not set to an empty string.
DEMO_INHERITED_TOKEN:
  remove: true
```

A mapping binding can give `vault_path_template` instead of `path`: `{env}` is filled
from `--env` and `{service}` from the manifest's top-level `service`.

### What the child inherits

The child environment starts as a **copy of the runner's own environment**, minus
the runner's control variables (`WM_RUNTIME_VAULT_RUNNER_PROVENANCE`, the two
bootstrap-principal variables, `WM_RUNTIME_VAULT_INHERITED_FDS`, and the vault's
own `WM_RUNTIME_VAULT_REDIS_URL`, which carries a password). Everything else the
runner was started with is passed through. Manifest bindings then apply on top:

| Binding | Effect on the child |
|---|---|
| `NAME: env/service/secret` or `path:` | injects the resolved vault plaintext |
| `secret: false` + `default:` | injects a fixed non-secret value |
| `remove: true` | deletes the inherited variable — the key is absent |

`remove: true` takes no other field except the documentation fields `description` and
`owner`: `path`, `runtime_vault_path`,
`vault_path_template`, `version`, `selector`, `default`, `secret`, `required`,
and `optional` are all rejected alongside it, because a removal supplies no value
and is idempotent — declaring a variable the runner never had is not an error.

Removals are audited apart from injections: the `runtime_vault_runner_inject_success`
event carries them in `runtime_vault_removed_env_vars`, never in
`runtime_vault_env_vars`. That field reports **what actually left the child**, so a
variable the runner never held is absent from it however loudly the manifest asked —
otherwise a misspelled target would read as a credential successfully withheld. For the
same reason an optional binding whose secret does not resolve appears there too: it also
takes an inherited value away. `--allow-env-fallback` changes that one case: a non-empty
inherited value stays and is listed in `runtime_vault_env_vars`. `env check` reports
`declared_removed`, which counts manifest lines and probes nothing.

Two limits are worth knowing before you rely on removal:

- **Removal targets go through the same denylist as injection.** `PATH`, `PYTHONHOME`,
  `PYTHONPATH`, `WM_RUNTIME_VAULT_INHERITED_FDS` and the `LD_*` / `DYLD_*` prefixes are
  refused as removal targets, not only as injection targets. That list was written for
  the injection hazard ("could hijack the exec'd process"), and for removal the hazard
  runs the other way — dropping `LD_PRELOAD` is hardening, while dropping `PATH` breaks
  the child. Until that is split, those names cannot be removed.
- **Removal matches the variable name exactly; some consumers read env case-insensitively.**
  POSIX environments are case-sensitive and so is this, but a program built on
  pydantic-settings (Prefect, for one) reads `prefect_api_key` and `PREFECT_API_KEY`
  alike. Removing one spelling there leaves the other readable, so a consumer with that
  property needs to strip case-insensitively in its own launcher as well.

Nothing checks that a removal target is safe to remove: taking away a variable a job
needs (`KIS_ENV`, `WMAH_DB_SCHEMA`) changes what that job does rather than failing it.
Removal lists are reviewed like the injection lists next to them.

Check the file's shape without touching Redis, then check that every required
binding actually resolves in the vault:

```bash
uv run wmah-secret env validate examples/minimal.manifest.yaml
uv run wmah-secret --dev-key --redis-key-prefix wmah \
  env check examples/minimal.manifest.yaml --env dev
```

A production-annotated manifest with real service paths is
`wmah-infra/manifests/lag.manifest.yaml`.

## Bootstrap runner prerequisites

`wmah-secret-run` refuses to load a manifest until the host has declared *who is
bootstrapping*. Three environment variables govern that, and the host sets them
(systemd unit in production, your shell in dev) — never the manifest:

| Variable | Value | Failure when missing or wrong |
|---|---|---|
| `WM_RUNTIME_VAULT_RUNNER_PROVENANCE` | `gateway_bootstrap` or `batch_bootstrap` | `WM_RUNTIME_VAULT_RUNNER_PROVENANCE is required`; an unknown value gives `… must be one of: gateway_bootstrap, batch_bootstrap` |
| `WM_RUNTIME_VAULT_GATEWAY_BOOTSTRAP_REDIS_PRINCIPAL` | expected Redis ACL user — read only when provenance is `gateway_bootstrap` | `… is required for gateway_bootstrap provenance` |
| `WM_RUNTIME_VAULT_BATCH_BOOTSTRAP_REDIS_PRINCIPAL` | expected Redis ACL user — read only when provenance is `batch_bootstrap` | `… is required for batch_bootstrap provenance` |

Exactly one principal variable is consulted, chosen by the provenance value. It
is compared against `ACL WHOAMI` before the manifest is loaded, and a mismatch
fails closed with `runtime vault runner principal mismatch`. On an ACL-less local
Redis the connected user is `default`, which is why the Quickstart sets the
principal to `default`.

All three, plus `WM_RUNTIME_VAULT_REDIS_URL`, are stripped from the child
environment before exec, so the exec'd process cannot re-read the vault's own
Redis credentials or re-assert its bootstrap identity.

## Phase 1 boundary

Phase 1 delivers two shared binaries from this project:

- `wmah-secret`: privileged admin/control-plane CLI
- `wmah-secret-run`: constrained bootstrap exec CLI

A third entry point, `wmah-vault`, is a dev-only helper rather than a shared
binary: `wmah-vault init` generates the local development master key under
`~/.wmah-key-vault/`, which the shared binaries load only with an explicit dev
opt-in and never in production.

The legacy `wm-secret` / `wm-secret-run` / `wm-vault` command names were
aliases of the same entry points. They were removed in wmah-key-vault#66 once
every downstream caller (systemd units, Prefect deployments, runbooks) had moved
to the `wmah-*` names, so only the three names above are installed.

The Phase 1 key-vault surface stays outside consuming services.
`wmah-llm-auth-gateway` remains an env-only consumer and must not host
key-vault API, UI, auth, or startup bootstrap behavior in-process.

## Phase 1 implemented surface

Current Phase 1 implementation in this project now includes:

- `wmah-secret` for privileged control-plane operations — `write` / `activate` / `deactivate` / `get` / `list` / `delete` / `inspect`, plus `env validate` / `env check` for static and resolve-time manifest env-contract validation
- `wmah-secret-run` for external bootstrap exec only
- Redis-backed encrypted key-vault storage with a dedicated `runtime_vault` namespace
- manifest-driven active-only bootstrap resolution and fail-closed runner behavior
- privileged mutations are pinned to approved Lua scripts and executed through an EVALSHA-only admin path
- `wmah-secret-run` requires host-owned `WM_RUNTIME_VAULT_RUNNER_PROVENANCE` (`gateway_bootstrap` or `batch_bootstrap`) and verifies `ACL WHOAMI` before manifest load
- approved Lua SHA exactness stays application-enforced — this half is real; the ACL half is
  not ours to provide, see below
- metadata-only commands (`list` / `inspect`) run without a master key, so read-only
  visibility can be granted without the ability to decrypt any secret
- focused unit / integration / security coverage for the current Phase 1 surface

## What the Redis ACLs do and do not constrain

An earlier revision listed *"Redis ACLs constrain command/key-family scope"* in the
implemented surface above. **That was not true, and it is the more dangerous kind of
untrue** — a reader takes it to mean a leaked Redis credential has a bounded blast
radius, and plans accordingly.

Measured on both dev nodes (2026-09-05, `ACL LIST`, hashes redacted):

```
port 53311  role=slave     user default  on sanitize-payload #… ~* &* +@all
                           user etluser  on sanitize-payload #… ~* &* +@all
port 53312  role=master    user default  on sanitize-payload #… ~* &* +@all
                           user etluser  on sanitize-payload #… ~* &* +@all
```

`~*` = every key pattern. `&*` = every pub/sub channel. `+@all` = every command. There is
no scoping of any kind. `sanitize-payload` is a RESTORE payload check, not a scope
restriction. So `wmah-secret-run`'s `ACL WHOAMI` verification tells you **which user you
are** and constrains nothing — it is a provenance check, and the README describes it as
one.

**This is an expectation of infrastructure this project does not own, not an implemented
property of this project.** The Redis is shared: we are allocated DB 13 on a cluster whose
other databases belong to other teams, and a dedicated cluster is something to request. We
connect as `etluser`, a shared account rather than a per-service principal. Provisioning
constrained ACLs there is not ours to do.

That boundary is already on record: `wmah-key-vault#1` (Phase 2a, path-scoped service
authorization) was closed **NOT_PLANNED**, and it named "Redis ACL key-pattern scoping per
service principal" as a *candidate mechanism to be chosen*, never as something in place.

**Nothing at the Redis level bounds a leaked credential.** What it does *not* yield is
plaintext: the values are stored encrypted and the master key is provisioned out-of-band,
never entering the vault — so what a leaked credential hands over is ciphertext. That much
is a property this project implements, not an expectation of infrastructure we do not own,
which is why it belongs in this section while the ACL claim did not. Everything else below
is open.

Framing it as a negative is deliberate. Two revisions of this paragraph named a boundary
that a credential holder simply walks around — first the ACLs, then the application layer —
and both read as *"something is protecting this"* to anyone who stopped at the first
sentence. Encryption is real, but stating it as *the* boundary invites the same reading a
third time. What follows is therefore an exception list, not a defense list:

| A holder of leaked Redis credentials | Outcome |
|---|---|
| reads a secret's value | ❌ ciphertext only — the master key is not in Redis |
| reads a version record's metadata | ✅ not encrypted — only `envelope` is. `RuntimeVaultSecretVersion` (`models.py`) stores `path`, `version`, `key_id`, `env`, `service`, `secret_name`, `created_at`, `activated_at`, and `activated_by` in the clear. Read together these map **who administers which secret in which environment** — enough to pick the next target even without decrypting anything |
| deletes or overwrites entries | ✅ **nothing stops this** — encryption is confidentiality, not integrity or availability |
| runs arbitrary Lua | ✅ `+@all` includes `EVAL` and `SCRIPT LOAD` — a holder does not need the approved scripts at all, let alone their SHAs |

🔴 **The EVALSHA-only admin path is not this boundary.** It constrains what reaches Redis
*through this application*, and a credential holder connects with `redis-cli` instead. Its
true scope is stated above, in the list of what the admin path enforces.

That the last three rows all come out `✅` is not three separate gaps. `_permission_guard`
(`store.py`) exists to turn a Redis ACL denial into a typed error — this project
deliberately places the authorization boundary **in Redis** rather than checking in-process.
With the ACLs at `~* &* +@all`, that boundary is not weak; it is absent. Reading the rows as
items to close one by one gets the shape wrong.

## Metadata reads without a master key

`list` and `inspect` never decrypt — they return paths, versions, and activation
state only. Both therefore run when no master-key source (`--dev-key`,
`--master-key-file` or `--master-key-fd`) is supplied, which lets an operator be given
visibility into *what* the vault holds without the ability to reveal any value. Outside
dev, the key file or descriptor must come from a platform credential directory
(`/run/credentials/` or `/run/secrets/`). Every other command that reaches the vault
(`get`, `write`, `activate`, `deactivate`, `delete`, and `env check`) still requires a key
and fails naming the command when one is absent.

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
- **Read-only is enforced by the store, not only by the CLI.** `activate`, `deactivate`
  and `delete` move pointers without decrypting, so nothing cryptographic prevents a keyless caller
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
- `wmah-secret-run` alone gives zero masters a few more chances (kv#81): a candidate
  that timed out, or a failover caught between demoting the old master and promoting
  the new one, clears by itself, and for a once-a-day job the next scheduled attempt
  is a day away. Up to `REDIS_MASTER_RESOLUTION_ATTEMPTS` passes, `REDIS_MASTER_RETRY_DELAY_SECONDS`
  apart, none started past `REDIS_MASTER_RESOLUTION_BUDGET_SECONDS`
  (`src/wm_runtime_vault/bootstrap.py`); a first pass that finds the master waits for
  nothing. Two masters are never retried. `wmah-secret` and the admin app keep a single
  pass.
- When `wmah-secret-run` exits before running its command, the reason goes to stderr
  **and** to the system log under the identifier `wmah-secret-run`
  (`journalctl SYSLOG_IDENTIFIER=wmah-secret-run`). Under Prefect the job runner keeps
  only the size of a job's stderr, so the journal is the only place that text survives;
  a unit that runs the CLI directly gets it in its journal twice. Only the runner's own
  pre-exec reason can get there — after `execve` no code of this package runs — and it
  carries no credential: candidate URLs are masked, and one whose password holds an
  unencoded `/`, `?` or `#` is withheld whole (`tests/security/test_runner_syslog_no_secrets.py`).
  The record never changes the exit: with no syslog socket it is dropped.

When the flag is omitted entirely, both CLIs fall back to the
`WM_RUNTIME_VAULT_REDIS_URL` environment variable (whitespace-separated for
multiple candidates, so whitespace inside a password must be percent-encoded;
a candidate that is not `redis://`, `rediss://` or `unix://` is refused by
position, never quoted). A Redis URL carries its password, and CLI arguments are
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

## Admin app

`python -m wm_runtime_vault.admin` is an HTTP API for vault operators (kv#69; its UI is
`admin-ui/`, kv#71 — see *Admin UI* below). After signing in, an operator can list every path and version without the
master key, write a new secret or a new version, switch or roll back the active version,
switch a path off (kv#90: its activation pointer only, never the app's own secrets), reveal
a value after giving a reason, and search the PostgreSQL audit projection and chart its
counts over time. There is no delete. Every vault audit event it causes carries
`provenance=admin_ui` and the signed-in operator as `actor`; the runner and the CLIs are
unchanged.

Operating it — rotation, rollback, access review, incident response, how to read its audit
rows, and the accepted risks with their decision sources — is in
[`docs/operations/vault-admin-runbook.md`](docs/operations/vault-admin-runbook.md).

### Install into its own environment

```bash
# Never into the runner's environment (wmah-kv): that one must not carry web dependencies.
UV_PROJECT_ENVIRONMENT=/path/to/wmah-kv-admin uv sync --extra admin --no-dev --frozen
/path/to/wmah-kv-admin/bin/python -m wm_runtime_vault.admin
```

There is deliberately no console script for it: the runner environment installs this
package without the `admin` extra, where such a command could not run.

Operator entries use the ops-console credential format (`user:scrypt$N$r$p$salt$hash`) and
are issued the same way — the password on stdin, at least 12 characters. Every entry must
carry the same scrypt parameters (N, r, p and hash length), as everything this helper issues
does; a roster that mixes them refuses to start (kv#80). An unknown name is checked against
a dummy with those parameters, and an entry with others would answer in a different time.
No entry may be weaker than the issued parameters (N=16384, r=8, p=1, kv#85) either:
with no sign-in limit, the scrypt cost is what bounds guessing, so a weaker roster also
refuses to start:

```bash
python -m wm_runtime_vault.admin.credential alice      # prints one entry
```

### Environment

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `WMAH_VAULT_ADMIN_PORT` | yes | — | TCP port. The bind address is always `127.0.0.1` and cannot be changed. |
| `WMAH_VAULT_ADMIN_REDIS_KEY_PREFIX` | yes | — | Vault key prefix (canonical `wmah`, see *Redis key prefix*); returned by `GET /vault-admin/auth/session` |
| `WM_RUNTIME_VAULT_REDIS_URL` | yes | — | Redis candidates, whitespace-separated — the CLIs' contract. The account must be allowed `ROLE`. |
| `WMAH_VAULT_ADMIN_OPERATORS` | yes | — | Operator entries, `;`- or newline-separated |
| `WMAH_VAULT_ADMIN_SESSION_KEY` | yes | — | HMAC key for sessions and CSRF tokens, at least 32 characters. Changing it signs everyone out. |
| `WMAH_VAULT_ADMIN_DATABASE_URL` | yes | — | PostgreSQL DSN for audit search (wmah-data `vault_audit`, V042 or later) |
| `WMAH_VAULT_ADMIN_SESSION_TTL_SECONDS` | no | `3600` | Session lifetime — a twelfth of ops-console's 12 h, since this session can reveal plaintext |
| `WMAH_VAULT_ADMIN_AUDIT_STATEMENT_TIMEOUT_MS` | no | `15000` | PostgreSQL `statement_timeout` for each audit SQL statement, set inside each read-only transaction; a statement past it answers `503 audit_query_timeout`. It bounds one statement, not a request: at the default `/overview` can take about 50 s (3 statements plus the 5 s connect), so raise it only with the ingress's read timeout (nginx default 60 s) in mind |
| `WMAH_VAULT_ADMIN_MASTER_KEY_FILE` | no | unset | Opt-in: the master key file, from a platform credential path (`/run/credentials/…`) |
| `WMAH_VAULT_ADMIN_DEV_KEY` | no | unset | Opt-in with `1`: the dev key at `~/.wmah-key-vault/master.key` (dev only) |
| `WMAH_VAULT_ADMIN_UI_DIST` | no | unset | Built UI directory, served at `/vault-admin/`; unset serves the API only |
| `WMAH_VAULT_ADMIN_COOKIE_SECURE` | no | `0` | `1` adds `Secure` to the session cookie. The public-port deployment must set it; it is off by default because WebKit (Safari) drops a `Secure` cookie over the tunnel's plain `http://localhost` (see *Reaching it*) |

A required value that is missing or unusable stops the process with exit code 2 and a
message naming the variable — never its value. So does any of the sign-in limit settings
the app no longer has: `WMAH_VAULT_ADMIN_LOGIN_MAX_FAILURES_GLOBAL`, removed in kv#80, and
`WMAH_VAULT_ADMIN_LOGIN_MAX_FAILURES_PER_ACCOUNT` and `WMAH_VAULT_ADMIN_LOGIN_WINDOW_SECONDS`,
removed in kv#86 with the lock itself. A deployment that still sets one is refused at start
rather than left believing a limit protects it. Unset them. With neither master-key opt-in set, write,
activate, deactivate and reveal answer `503 master_key_disabled`, and a set opt-in whose key cannot be
loaded answers `503 master_key_unavailable`; metadata reads work either way. The key is read
from its file for each of those requests and not kept between them.

### Reaching it

The app binds `127.0.0.1` only, and nothing changes that. There are two ways in, and both
arrive on loopback (kv#80):

- **The public port**, `https://<TLS_DOMAIN>:28007/vault-admin/`. The wmah-infra
  ingress nginx terminates TLS there and proxies to `127.0.0.1:<WMAH_VAULT_ADMIN_PORT>`,
  rewriting `Host` to that loopback address — the shape it already uses for ops-console. The
  server block, certificate and firewall are wmah-infra's. This deployment must set
  `WMAH_VAULT_ADMIN_COOKIE_SECURE=1`. `<TLS_DOMAIN>` stands for the TLS name that ingress
  serves — the `server_name` wmah-infra's `nginx/wmah-ingress.conf` is rendered with on the
  host (wmah-infra `docs/operations/ingress-deploy.md`, Step 3). No document here names it.
- **The SSH tunnel**, which still works as a fallback:

  ```bash
  ssh -L 18443:127.0.0.1:<WMAH_VAULT_ADMIN_PORT> <dev-server>
  # http://localhost:18443/vault-admin/  (API under /vault-admin/api/, sign-in under /vault-admin/auth/)
  ```

  The tunnel reaches the same process, so with `Secure` on, the cookie is `Secure` there too.
  Over plain `http://localhost` and `http://127.0.0.1`, Playwright 1.63 measured Chromium 153
  and Firefox 155 keeping that cookie, and WebKit 26.6 dropping it: the sign-in succeeds and
  the next request is unauthenticated. Use Chrome or Firefox for the tunnel. The E2E lane
  pins the Chromium half.

The app has a port of its own rather than a path under `:28001`, because an origin is scheme,
host *and port*. Under `:28001` the app would share an origin with ops-console (`/`) and
Grafana (`/grafana/`), and a script running in either — an XSS there — could call
`GET /vault-admin/auth/session`, read the `csrf` from its body, and go on to reveal and
write. The cookie's `Path` does not prevent that: path scoping is not a security boundary
(RFC 6265 §4.1.2.4). There is no IP allow-list and no limit on failed sign-ins (kv#86); the
operator's password, checked with scrypt, and CSRF are the defences. On the public port the
ingress nginx passes sign-ins on at one a second (wmah-infra#352). That limits how fast
sign-ins arrive from everyone together; it counts no failures and locks nobody out. Its cost
is that a flood of sign-ins shuts the public port, and the tunnel is the way in until it stops
(*Risks accepted*).

No forwarded header is trusted (`proxy_headers=False`): the app logs every request as coming
from `127.0.0.1`. The front host in front of the public port SNATs every client to one address
(`10.0.0.1`, kv#80), so nginx sees that one address for everyone as well. Redirects (such as
`/vault-admin` → `/vault-admin/`) are sent as a path rather than a URL built from the `Host`
nginx rewrote, so they land on whichever address the browser used.

A request whose `Host` does not name loopback (`localhost`, `127.0.0.1`, `[::1]`) is refused
— the DNS-rebinding defence. Only the hostname is compared: the browser's `Host` carries the
tunnel's local port, which the operator picks, so the port is not checked. Behind nginx the
`Host` is the rewritten loopback address, so the same rule admits it.

Every request under `/vault-admin/api/` and `/vault-admin/auth/` needs the session cookie
(sign-in excepted), and every state-changing one the CSRF token from
`GET /vault-admin/auth/session` in `X-CSRF-Token`. A reveal is recorded in the audit stream
*before* the value is decrypted; if that record cannot be written, the answer is
`503 audit_unavailable` and no value is returned.

### Risks accepted, not solved

- **Same-uid key access.** The process reads the master key file on demand, so anything
  running as the same user can read it too. Loopback-only binding, sign-in and CSRF narrow
  who can make the process use it; they do not protect the file.
- **Memory wipe is not guaranteed.** The key and revealed values are dropped after each
  request, but Python cannot overwrite them in memory
  ([cryptography.io, limitations](https://cryptography.io/en/latest/limitations/)).
- **The cookie is not port-isolated** (RFC 6265 §8.5). `HttpOnly`, `SameSite=Strict` and
  `Path=/vault-admin` keep it from scripts, cross-site requests and other paths, but another
  app on the operator's `localhost` that serves `/vault-admin/` would receive it — and so,
  without `Secure`, would a plain-`http` request to the public host name on any port. That is
  why the public-port deployment sets `WMAH_VAULT_ADMIN_COOKIE_SECURE=1`. `Secure` stays off by
  default for the tunnel's sake (WebKit drops it on `http://localhost`, see *Reaching it*), and
  the `__Host-` prefix is not used (it requires `Secure`, and Chrome refuses it on
  `http://localhost` — httpwg/http-extensions#2605).
- **Read-only PostgreSQL is bug prevention, not attack defence.** Every transaction is
  `BEGIN READ ONLY`, but the shared `wm_user` owns `vault_audit`: a compromised app could open
  a read-write transaction and delete audit rows.
- **Anyone who knows an operator's name can guess its password** (kv#86). Failed sign-ins
  are not counted, so nothing locks. Every request arrives from `127.0.0.1` and
  the front host SNATs every client to one address, so any limit — per account, across
  accounts or per address — is one that anyone on the internet could fill to lock operators
  out; the lock was removed rather than kept as that. Through the public port the ingress
  nginx passes one sign-in a second (wmah-infra#352), so guessing there runs at about one a
  second. Where a guesser reaches the app directly — the tunnel, or a local account on this
  host — what bounds guessing is the scrypt
  cost, and a roster weaker than the issued parameters refuses to start (kv#85), so with
  4 checks at once (`MAX_INFLIGHT_VERIFY`) it is at most about 80 a second on a quiet
  4-CPU host (60 measured over HTTP at load 6, kv#86). The password's own
  strength — random and long — is the defence; issue it that way. A name that is no
  operator's is answered exactly like one (same status and body, and a scrypt check against
  a dummy with the roster's parameters), so guessing does not reveal which names exist. A
  sign-in is accepted only as `Content-Type: application/json` and anything else is refused
  (415) before the password is checked, so a page on another site cannot make an operator's
  browser try passwords for it.
- **The sign-in page of a process that holds the master key is on the internet** (kv#80).
  The public port puts the login of the process that reads the master key within anyone's
  reach, with no IP allow-list in front: the password (scrypt) and CSRF are the defences.
- **Anyone can keep sign-in busy while they keep trying** (kv#80 1R). At most 4
  password checks run at once (`MAX_INFLIGHT_VERIFY`); a sign-in beyond that answers
  `503 busy` with `Retry-After: 1`. Anonymous attempts under any name can keep those slots
  full — the 1R review measured an operator getting through 5 times in 48 against 8 such
  connections on loopback. Since wmah-infra#352 the ingress nginx passes public-port sign-ins
  on at one a second (burst 5) and refuses the rest itself, in the same shape (`503`,
  `{"error":"busy", …}`, `Retry-After: 1`), so a flood through the public port no longer
  fills the slots. Behind the SNAT that limit is one bucket for everyone, though, so the
  flood shuts the public port instead: in wmah-infra's measurement (8 connections flooding
  nginx, an operator signing in 40 times a run) the operator got in through the public port
  2 times in 200 and through the tunnel 200 times in 200, against 41 in 120 and 26 in 120
  with no limit (wmah-infra `docs/operations/vault-admin-deploy.md` §6-1). During a flood,
  use the tunnel. Nothing is locked, and it ends when the attempts stop.
- **No log on this host names the client** (kv#80). With no forwarded header trusted, the
  app logs every request — failed sign-ins included — as coming from `127.0.0.1`, and behind
  the front host's SNAT nginx's access log carries one address for everyone. Failed sign-ins
  can be counted and timed, not attributed.
- **Signing out does not revoke a session.** Sessions are signed tokens, not server state: sign
  out clears the browser's cookie, but a copied token stays valid until it expires
  (`WMAH_VAULT_ADMIN_SESSION_TTL_SECONDS`). To end sessions early, remove the operator from
  `WMAH_VAULT_ADMIN_OPERATORS` and restart (their sessions are refused from then on), or change
  `WMAH_VAULT_ADMIN_SESSION_KEY` and restart (everyone's are).
- **The app's own secrets are writable through it** (`*/wmah-vault-admin/*`). They reach the
  app as environment variables at start, so a change applies at the next restart — responses
  carry `restart_required: true`, and the overview lists those writes separately.

### Test lanes

```bash
WMAH_REQUIRE_REDIS=1 WMAH_REQUIRE_PG=1 WMAH_REQUIRE_JOURNAL=1 uv run --extra admin pytest -q -rs
uv run --exact pytest -q        # runner environment: admin tests skip on the missing import
```

With `WMAH_REQUIRE_REDIS=1` / `WMAH_REQUIRE_PG=1` a missing docker (or migration directory)
fails the run instead of skipping. `WMAH_REQUIRE_JOURNAL=1` does the same for the runner tests
that read `wmah-secret-run`'s failure record back out of journald (they need `journalctl`, a
journal this user can read and, to hide `/dev/log` from one run, `unshare` with unprivileged
user namespaces). A run therefore leaves a few dozen short records in the local journal,
fixture text only, under `wmah-secret-run` and `wmah-kv-*` identifiers. The PostgreSQL tests migrate a disposable `postgres:17`
with flyway, using the sibling checkout's `../wmah-data/migration` — or the directory in
`WMAH_DATA_MIGRATION_DIR` (empty counts as unset).

### Admin UI

`admin-ui/` is the operator UI (Vite + React + shadcn/ui), served by the app from the same
origin. Build it and point `WMAH_VAULT_ADMIN_UI_DIST` at the output:

```bash
cd admin-ui && npm ci && npm run build          # -> admin-ui/dist, built for /vault-admin/
WMAH_VAULT_ADMIN_UI_DIST=/path/to/admin-ui/dist python -m wm_runtime_vault.admin
# https://<TLS_DOMAIN>:28007/vault-admin/, or http://localhost:18443/vault-admin/
# through the tunnel (see *Reaching it*)
```

The app gzips these files (fonts are compressed already) and never an API or sign-in
response, whose compressed length could leak what it holds. A browser asks for `index.html`
on every visit and keeps the hashed files under `assets/`, so a deploy shows at the next
load. The ⌘K / Ctrl+K path search is fetched when it is first opened: in a page left open
across a deploy it can fail to load, and its dialog says to reload the page. `npm run build`
fails when the JS fetched before the first screen, or all of it, is over its budget
(`admin-ui/src/lib/dist-rules.ts`).

For UI work, `WMAH_VAULT_ADMIN_DEV_BACKEND=http://127.0.0.1:<WMAH_VAULT_ADMIN_PORT> npm run dev`
proxies `/vault-admin/api` and `/vault-admin/auth` to a running app; open
`http://localhost:5173/vault-admin/`. Without the variable the dev server has no backend.

Every inventory or detail read is an audit event, so the UI reads sparingly (kv#73). The
overview and the inventory — one `list` plus one `inspect` per path each — are read the first
time each is opened in a session (opening the ⌘K / Ctrl+K path search reads the inventory
too, if it is not read yet), then only when *새로고침* is pressed or after a write,
activation or switch-off made in the UI. Until then they can lag a change another operator or
the CLI made; each shows when it was read (*마지막 읽음*) beside *새로고침*. A secret's page —
one `inspect` — is read every time it is opened, so a switch or rollback is decided on current
versions. There is no focus refetch, polling or retry.
Charts read PostgreSQL only (`GET /vault-admin/api/audit/buckets` and the
audit search), together with their screen's own read — no extra vault reads. The inventory's
*7일 활동* column does the same through `GET /vault-admin/api/audit/path-series`, which counts
each path's reads and changes in PostgreSQL. Choosing another period for the overview's chart
reads PostgreSQL alone, once per period until 새로고침 or a write, activation or switch-off made
in the UI. A revealed value
needs a reason, is held in component state only and is dropped after `REVEAL_AUTO_HIDE_SECONDS`
(`admin-ui/src/lib/constants.ts`, with every other path, timing and limit; animation
durations are in the CSS instead, such as `--motion-*` in `admin-ui/src/index.css`).
There is no delete anywhere.

```bash
cd admin-ui
npm run typecheck && npm test                   # unit tests on pure functions
npx playwright install chromium                 # once
WMAH_REQUIRE_E2E=1 npm run e2e
```

The E2E lane builds the UI and runs it against the real app (`uv run --extra admin`, once
with the dev-key opt-in and a throwaway key, once keyless with the session cookie's `Secure`
on, as on the public port) over a disposable docker Redis and a `postgres:17` migrated by
flyway from the same migration directory as the PostgreSQL tests above, and judges each
action by the Redis audit stream. The browser reaches both over plain `http` on loopback —
the tunnel's shape. Without
`WMAH_REQUIRE_E2E=1`, a missing docker, browser, uv or migration directory reports the lane
as SKIPPED and exits 0; with it, the run fails.
