// Response shapes of the vault admin API (src/wm_runtime_vault/admin/app.py).

// The limits GET /audit/buckets enforces: the narrowest bucket it accepts, and the most
// buckets one window may be cut into.
export type AuditLimits = {
  bucket_min_seconds: number
  buckets_max: number
}

export type Session = {
  user: string
  csrf: string
  key_prefix: string
  audit_limits: AuditLimits
}

export type VersionView = {
  version: string
  key_id: string
  created_at: string
  activated_at: string | null
  activated_by: string | null
  is_active: boolean
}

export type SecretView = {
  path: string
  env: string
  service: string
  secret_name: string
  own_secret: boolean
  active_version: string | null
  activated_at: string | null
  activated_by: string | null
  key_id: string | null
  versions: VersionView[]
}

export type Inventory = {
  key_prefix: string
  secrets: SecretView[]
}

export type WriteResult = {
  path: string
  version: string
  is_active: boolean
  restart_required: boolean
}

export type ActivateResult = {
  path: string
  version: string
  activated_at: string
  activated_by: string | null
  restart_required: boolean
}

export type DeactivateResult = {
  path: string
  // The version this call switched off, as the vault recorded it.
  prior_active_version: string | null
}

export type RevealResult = {
  path: string
  version: string
  value: string
  is_active: boolean
  key_id: string
  created_at: string
}

export type AuditItem = {
  stream_entry_id: string
  event_type: string
  occurred_at: string
  secret_path: string | null
  version: string | null
  key_id: string | null
  active_version: string | null
  prior_active_version: string | null
  provenance: string | null
  principal: string | null
  operation: string | null
  prefix: string | null
  path_count: number | null
  is_active_read: boolean | null
  deleted_version_count: number | null
  actor: string | null
  outcome: string | null
  is_lifecycle: boolean
  can_decrypt: boolean | null
  reason: string | null
  own_secret: boolean
}

export type AuditPage = {
  items: AuditItem[]
  next_cursor: string | null
}

// GET /audit/buckets: the search's rows counted per bucket of [since, until).
export type AuditBucket = {
  start: string
  events: number
  denied: number
  decrypt_failures: number
  read_access: number
  // As the overview counts it: can_decrypt false, this app's own reads left out.
  keyless: number
  // As the path series counts them, over every path: value reads (`read_access` with
  // operation `read`) and lifecycle events.
  reads: number
  changes: number
}

export type AuditBuckets = {
  since: string
  until: string
  bucket_seconds: number
  // Every bucket from since on, zero-filled; the last one ends at until.
  buckets: AuditBucket[]
  // The newest event in the projection, whatever the filters (null: none at all).
  latest_event_at: string | null
  // Only when the request set hide_runner_reads=1: the runner reads it left out, over the
  // whole window, under the same other conditions.
  hidden_runner_reads?: number
}

// GET /audit/path-series: per path, the reads (`read_access` with operation `read`) and the
// changes (lifecycle events) in each bucket of [since, until).
export type AuditPathSeries = {
  since: string
  until: string
  bucket_seconds: number
  // How many buckets every array holds; the last one ends at until.
  bucket_count: number
  // The newest event in the projection (null: none at all).
  latest_event_at: string | null
  // Only paths with a counted event in the window, ordered by path.
  paths: { secret_path: string; reads: number[]; changes: number[] }[]
}

export type MasterKeySource = "file" | "dev" | "disabled"

export type Overview = {
  key_prefix: string
  master_key_source: MasterKeySource
  inventory: {
    secrets: number
    services: number
    versions: number
    without_active_version: number
    own_secrets: number
  }
  audit: {
    total: number
    lifecycle: number
    access: number
    read_access_24h: number
    keyed_24h: number
    keyless_24h: number
    keyless_admin_ui_24h: number
    unobserved_24h: number
    denied: number
    decrypt_failures: number
    // The same signals over every row kept (access rows are pruned, lifecycle rows are not).
    keyless: number
    keyless_admin_ui: number
    read_access: number
    keyed: number
    unobserved: number
    denied_24h: number
    decrypt_failures_24h: number
  }
  // When PostgreSQL counted every *_24h figure in `audit`: a whole second.
  audit_counted_at: string
  // The window those figures count, [since, until), until = audit_counted_at. Sent back
  // unchanged as an audit search's since/until, it lists exactly the rows a figure counted.
  audit_window: { since: string; until: string }
  read_access_by_provenance: { provenance: string | null; events: number }[]
  own_secret_writes: {
    total: number
    recent: {
      occurred_at: string
      event_type: string
      secret_path: string
      version: string | null
      actor: string | null
      provenance: string | null
    }[]
  }
  // The newest events, without this app's own list and inspect lookups.
  recent_events: {
    stream_entry_id: string
    occurred_at: string
    event_type: string
    operation: string | null
    secret_path: string | null
    prefix: string | null
    actor: string | null
    provenance: string | null
  }[]
}
