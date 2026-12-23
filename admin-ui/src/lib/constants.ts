// Every path, header name, timing and limit the UI depends on, in one place.
//
// The first group restates the backend's contract (src/wm_runtime_vault/admin/config.py);
// the E2E lane runs against that backend, so a drift between the two goes red there.

// --- the backend's contract ---------------------------------------------------------------

export const BASE_PATH = "/vault-admin"
export const API_PREFIX = `${BASE_PATH}/api`
export const AUTH_PREFIX = `${BASE_PATH}/auth`
export const LOGIN_PATH = `${AUTH_PREFIX}/login`
export const SESSION_PATH = `${AUTH_PREFIX}/session`
export const LOGOUT_PATH = `${AUTH_PREFIX}/logout`
export const INVENTORY_PATH = `${API_PREFIX}/inventory`
export const OVERVIEW_PATH = `${API_PREFIX}/overview`
export const AUDIT_PATH = `${API_PREFIX}/audit`
export const SECRETS_PATH = `${API_PREFIX}/secrets`

// The one Content-Type a sign-in is accepted with (anything else is a 415).
export const JSON_MEDIA_TYPE = "application/json"
// Sent on every state-changing request; the token comes from the session body.
export const CSRF_HEADER_NAME = "x-csrf-token"

// Recorded on every audit event the app causes.
export const ADMIN_PROVENANCE = "admin_ui"
// The service segment of the app's own secrets (`<env>/wmah-vault-admin/<NAME>`): a write
// there takes effect when the app restarts.
export const OWN_SERVICE_SEGMENT = "wmah-vault-admin"
// The overview's latest events: how many, and the lookups this app makes to draw its own
// screens, which that list leaves out (RECENT_EVENTS_LIMIT, ADMIN_LOOKUP_OPERATIONS).
export const RECENT_EVENTS_LIMIT = 6
export const ADMIN_LOOKUP_OPERATIONS = ["list", "inspect"] as const

export const REVEAL_REASON_MAX_LENGTH = 500
export const AUDIT_PAGE_MAX_LIMIT = 200

// The audit histogram's counts (PostgreSQL only). The narrowest bucket it accepts and the
// most buckets one window may be cut into come with the session (`audit_limits`).
export const AUDIT_BUCKETS_PATH = `${AUDIT_PATH}/buckets`
// The inventory's 7일 활동 (PostgreSQL only): every path's counted reads and changes per
// bucket of one window, refused by the same bucket rules as the histogram.
export const AUDIT_PATH_SERIES_PATH = `${AUDIT_PATH}/path-series`

// --- UI choices -------------------------------------------------------------------------

// Every time on screen is an absolute time in KST, whatever zone the browser is in, and
// 직접 지정 inputs are read (and labelled) in it too. Asia/Seoul has kept no daylight saving
// time since 1988, so the one label names every instant the audit holds.
export const DISPLAY_TIME_ZONE = "Asia/Seoul"
export const DISPLAY_TIME_ZONE_LABEL = "KST"
// The one notation a time on screen carries — after a stamp, in a column head, in a
// caption. Only the 직접 지정 input labels name the zone inside their own parentheses.
export const DISPLAY_TIME_ZONE_TAG = `(${DISPLAY_TIME_ZONE_LABEL})`

// How long a revealed value stays on screen before it is dropped from the DOM.
export const REVEAL_AUTO_HIDE_SECONDS = 30
export const REVEAL_COUNTDOWN_TICK_MS = 1000

export const AUDIT_PAGE_SIZE = 50
// The "recent audit" list on a secret's page.
export const SECRET_RECENT_AUDIT_LIMIT = 20

// The env whose paths can only be switched off after typing the path itself: the backend
// gives env no meaning, so this is a UI choice.
export const PROD_ENV = "prod"

// The window behind the overview's "최근 24시간" column, as the backend counts it.
export const OVERVIEW_WINDOW_HOURS = 24

// How long wmah-data's audit sink keeps access rows in PostgreSQL: the sink's default for
// `VAULT_SINK_ACCESS_RETENTION_DAYS`, which wmah-data enforces and key-vault does not, so
// this is the one restatement of it (a deployment that overrides the env is not followed);
// reveals and lifecycle rows are kept for good.
export const ACCESS_RETENTION_DAYS = 90

// The audit screen's windows. Each resolves to [floor(now − seconds, step), ceil(now, step))
// on multiples of the step on the KST wall clock — KST 경계 (7일은 0·6·12·18시) — so the
// whole rolling span is covered (lib/audit-range.ts).
export const AUDIT_PRESETS = [
  { id: "1h", label: "1시간", seconds: 3600, stepSeconds: 300 },
  { id: "24h", label: "24시간", seconds: 86400, stepSeconds: 3600 },
  { id: "7d", label: "7일", seconds: 604800, stepSeconds: 21600 },
] as const
export type AuditPresetId = (typeof AUDIT_PRESETS)[number]["id"]
export const AUDIT_DEFAULT_PRESET: AuditPresetId = "24h"
// 직접 지정 with no `until` ends at the end of the minute it was applied in.
export const AUDIT_OPEN_UNTIL_STEP_SECONDS = 60

// 직접 지정's histogram: the smallest of these steps that cuts the window into at most
// CUSTOM_BUCKETS_MAX bars (whole days beyond the last one). Presets use their own step.
export const CUSTOM_BUCKET_STEPS_SECONDS = [
  60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400, 172800,
  345600, 604800, 1209600,
] as const
export const CUSTOM_BUCKETS_MAX = 48

// The window behind the overview ledger's sparklines, read in that preset's steps.
export const LEDGER_SERIES_PRESET: AuditPresetId = "7d"
// The periods the overview's 읽기와 변경 offers besides 직접 지정, and the one it opens on: the
// ledger's, so the two are one read.
export const OVERVIEW_PRESETS: readonly AuditPresetId[] = ["24h", "7d"]
export const OVERVIEW_DEFAULT_PRESET: AuditPresetId = LEDGER_SERIES_PRESET

// The inventory's 7일 활동 spark (components/activity-spark.tsx; values
// from its dataviz pass), in SVG user units, which are CSS px at 1×: a 1-unit bar keeps
// whole device pixels. Each slot is a bar and a gap, so the preset's 29 slots are the 58 px
// the cell was sized at. Reads grow up from one baseline hairline in a 14-unit
// band, a bucket with any read at least 1 unit tall; a change is a tick 2 units under the
// baseline, 3 tall. 19 units in all, under the overview sparkline's 24 px, so no row grows.
export const ACTIVITY_SLOT_PITCH = 2
export const ACTIVITY_BAR_WIDTH = 1
export const ACTIVITY_PLOT_HEIGHT = 14
export const ACTIVITY_BAR_MIN = 1
export const ACTIVITY_BASELINE_HEIGHT = 1
export const ACTIVITY_TICK_GAP = 2
export const ACTIVITY_TICK_HEIGHT = 3
// The legend's key for a mark: the mark in a slot of its own, with an empty slot of
// baseline on each side.
export const ACTIVITY_KEY_SLOTS = 3

// The version timeline reads each lifecycle action in pages of AUDIT_PAGE_MAX_LIMIT, up to
// this many pages, and says so when there is more.
export const VERSION_HISTORY_MAX_PAGES = 5

// 활성 후 경과일 warns past this many whole days — the default of AWS Config's
// secretsmanager-secret-periodic-rotation and Security Hub SecretsManager.4. Display only.
export const ROTATION_AGE_WARN_DAYS = 90

export const TOAST_TIMEOUT_MS = 5000

// A navigation's urgent commit sets ROUTE_PENDING_ATTR on <html> until the new screen
// replaces the old one (App.tsx); index.css hides every SENSITIVE_ATTR node under it, so a
// revealed value is in no frame or view-transition snapshot of a screen being left. CSS
// cannot import these, so a source rule checks index.css names them.
export const ROUTE_PENDING_ATTR = "data-route-pending"
// The screen being left is clipped to the window for its snapshot (App.tsx). To each side the
// clip reaches this far past the screen, the main column's narrowest padding (p-4), as a
// negative inset: a card's shadow (--card-shadow) reaches past the screen's edge and would
// go out as a navigation starts.
export const ROUTE_CLIP_SIDE_OUTSET_PX = 16
export const SENSITIVE_ATTR = "data-sensitive"
// 모두 펼치기 and 모두 접기 mark the inventory table with INSTANT_ATTR for the one commit
// that opens or closes every group; index.css turns every transition under it off, so the
// change is instant (one group's open or close animates). A source rule checks the name.
export const INSTANT_ATTR = "data-instant"

// Results drawn for other conditions than the ones applied — the audit screen's last
// table and histogram while a new search reads — carry STALE_ATTR; index.css draws their
// text muted and their marks translucent. A source rule checks the stylesheet names it.
export const STALE_ATTR = "data-stale"
// What the audit screen says, in its live status, while it shows those results.
export const STALE_STATUS_TEXT = "새 조건으로 읽는 중"

// Skeleton release: content that replaces its skeleton in the same mount carries CONTENT_ENTER_ATTR
// (lib/motion.ts), and index.css fades it in over --motion-content-in. A source rule checks
// the stylesheet names it.
export const CONTENT_ENTER_ATTR = "data-content-enter"
// A secret's versions skeleton has one row per version the cached inventory lists for
// the path; with no inventory read yet, this many — every path holds at least one version.
export const SKELETON_DEFAULT_ROWS = 1

// The decided range of each motion role index.css defines, in ms — inclusive bounds a
// source rule checks the stylesheet against: a route change's exit and enter 110–150,
// content replacing its skeleton Carbon's fast-02, 110, one group's open or close
// 150–240.
export const MOTION_RANGES_MS = {
  "--motion-route-exit": [110, 150],
  "--motion-route-enter": [110, 150],
  "--motion-content-in": [110, 110],
  "--motion-group-toggle": [150, 240],
} as const satisfies Record<`--motion-${string}`, readonly [number, number]>

// The path search's box, drawn twice: plain while the search is fetched
// (components/palette-dialog.tsx), then by the search itself.
export const PALETTE_PLACEHOLDER = "env/service/NAME 검색…"
export const PALETTE_SEARCH_LABEL = "시크릿 경로 검색"
