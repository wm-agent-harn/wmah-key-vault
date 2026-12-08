// The PostgreSQL audit rows the lane starts with, and what the specs expect of them.
//
// Nothing projects the Redis stream into PostgreSQL during the lane (that is wmah-data's
// sink, not part of this app), so the audit screens read exactly these rows — the same
// approach as the backend's test_admin_audit_pg.py. Times are relative to the INSERT's
// now(), so every "(24h)" figure is fixed.

export const SEED_PATHS = {
  // Lives in Redis too (the secret spec writes it); its recent audit comes from here.
  demo: "e2e/wmah-demo/API_TOKEN",
  // The app's own secret, written by bob — the overview highlights it.
  own: "e2e/wmah-vault-admin/WMAH_VAULT_ADMIN_OPERATORS",
  // Named by audit rows only, never written to Redis: an inventory reconstructed from the
  // audit log would count it, the Redis inventory does not.
  ghost: "e2e/ghost/ONLY_IN_AUDIT",
  // Enough keyed reads to need a second audit page.
  pager: "e2e/pager/TOKEN",
} as const

export const SEED_REVEAL_REASON = "INC-1 checked the rotated token"
export const SEED_PAGER_ROWS = 60

export const SEED_EXPECTED = {
  // Keyless reads in the last 24h by anyone but this app: the two CLI rows.
  keyless24h: 2,
  // This app's own keyless reads, counted apart.
  keylessAdminUi24h: 3,
  ownSecretWrites: 1,
} as const

const COLUMNS =
  "stream_entry_id, event_type, occurred_at, secret_path, version, provenance, operation, prefix, actor, outcome, is_lifecycle, can_decrypt, reason, prior_active_version, active_version"

function quote(value: string | null): string {
  return value === null ? "null" : `'${value.replaceAll("'", "''")}'`
}

type Row = [
  id: string,
  event: string,
  agoMinutes: number,
  path: string | null,
  version: string | null,
  provenance: string | null,
  operation: string | null,
  prefix: string | null,
  actor: string | null,
  outcome: string,
  lifecycle: boolean,
  canDecrypt: boolean | null,
  reason: string | null,
  // An activation's transition (the audit row's expansion shows it); null when omitted.
  priorActive?: string | null,
  active?: string | null,
]

const { demo, own, ghost, pager } = SEED_PATHS
const ROWS: Row[] = [
  [
    "s-own-1",
    "secret_write",
    40,
    own,
    "rv-own-2",
    "admin_ui",
    null,
    null,
    "bob",
    "ok",
    true,
    true,
    null,
  ],
  [
    "s-adm-1",
    "read_access",
    60,
    null,
    null,
    "admin_ui",
    "list",
    null,
    "alice",
    "ok",
    false,
    false,
    null,
  ],
  [
    "s-adm-2",
    "read_access",
    61,
    demo,
    null,
    "admin_ui",
    "inspect",
    null,
    "alice",
    "ok",
    false,
    false,
    null,
  ],
  [
    "s-adm-3",
    "read_access",
    62,
    own,
    null,
    "admin_ui",
    "inspect",
    null,
    "bob",
    "ok",
    false,
    false,
    null,
  ],
  // CLI events carry no provenance: these two are what the keyless figure exists for.
  [
    "s-cli-1",
    "read_access",
    80,
    null,
    null,
    null,
    "list",
    "e2e/wmah-demo",
    null,
    "ok",
    false,
    false,
    null,
  ],
  [
    "s-cli-2",
    "read_access",
    85,
    demo,
    null,
    null,
    "inspect",
    null,
    "ops-cli",
    "ok",
    false,
    false,
    null,
  ],
  [
    "s-rev-1",
    "read_access",
    90,
    demo,
    "v1",
    "admin_ui",
    "reveal",
    null,
    "alice",
    "authorized",
    false,
    true,
    SEED_REVEAL_REASON,
  ],
  [
    "s-ghost-1",
    "secret_write",
    100,
    ghost,
    "g1",
    null,
    null,
    null,
    null,
    "ok",
    true,
    true,
    null,
  ],
  // The path's first activation: nothing was active before v1.
  [
    "s-demo-2",
    "secret_activate",
    180,
    demo,
    "v1",
    "admin_ui",
    null,
    null,
    "alice",
    "ok",
    true,
    true,
    null,
    null,
    "v1",
  ],
  [
    "s-demo-1",
    "secret_write",
    181,
    demo,
    "v1",
    "admin_ui",
    null,
    null,
    "alice",
    "ok",
    true,
    true,
    null,
  ],
  [
    "s-denied-1",
    "permission_denied",
    200,
    "e2e/locked/X",
    "",
    "gateway_bootstrap",
    "read",
    "",
    null,
    "denied",
    false,
    null,
    null,
  ],
  // Outside the 24h window: counted in totals, never in a "(24h)" figure.
  [
    "s-old-cli",
    "read_access",
    30 * 60,
    demo,
    null,
    null,
    "inspect",
    null,
    "ops-cli",
    "ok",
    false,
    false,
    null,
  ],
]

function rowSql(row: Row): string {
  const [
    id,
    event,
    ago,
    path,
    version,
    provenance,
    operation,
    prefix,
    actor,
    outcome,
    lifecycle,
    canDecrypt,
    reason,
    priorActive = null,
    active = null,
  ] = row
  return `(${[
    quote(id),
    quote(event),
    `now() - interval '${ago} minutes'`,
    quote(path),
    quote(version),
    quote(provenance),
    quote(operation),
    quote(prefix),
    quote(actor),
    quote(outcome),
    String(lifecycle),
    canDecrypt === null ? "null" : String(canDecrypt),
    quote(reason),
    quote(priorActive),
    quote(active),
  ].join(", ")})`
}

/** One transaction, so every row shares one now(). The pager rows pair up on occurred_at,
 * so page boundaries fall inside ties that only stream_entry_id can order. */
export function seedSql(): string {
  return [
    "begin;",
    `insert into vault_audit.audit_events (${COLUMNS}) values ${ROWS.map(rowSql).join(", ")};`,
    `insert into vault_audit.audit_events (${COLUMNS})
       select 'p-' || lpad(i::text, 3, '0'), 'read_access',
              now() - interval '5 hours' - (i / 2) * interval '1 minute',
              ${quote(pager)}, 'rv-p', 'batch_bootstrap', 'read', null, null, 'ok', false, true, null, null, null
       from generate_series(1, ${SEED_PAGER_ROWS}) as i;`,
    "commit;",
  ].join("\n")
}
