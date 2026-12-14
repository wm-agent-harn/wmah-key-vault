// The E2E lane's settings, its fixed test-only credentials, and the check that it can run.
//
// The lane is the real backend (`python -m wm_runtime_vault.admin` via `uv run --extra
// admin`) over a disposable docker Redis and a disposable docker PostgreSQL migrated with
// the sibling wmah-data checkout — the same shape the backend's own docker tests use
// (tests/integration/_admin_harness.py, test_admin_audit_pg.py), and the same env names
// for images and the migration directory.
//
// WMAH_REQUIRE_E2E mirrors WMAH_REQUIRE_REDIS / WMAH_REQUIRE_PG: '1' turns a missing
// docker, browser, uv or migration directory into a failure; '0' or unset lets
// `npm run e2e` report the lane as skipped instead; anything else is refused, so a typo
// cannot quietly switch the requirement off.

import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, readdirSync } from "node:fs"
import { resolve } from "node:path"

export const REQUIRE_E2E_ENV = "WMAH_REQUIRE_E2E"
export const MIGRATION_DIR_ENV = "WMAH_DATA_MIGRATION_DIR"
// Set by global setup for the test workers: the running lane, as JSON.
export const LANE_STATE_ENV = "WMAH_ADMIN_UI_E2E_LANE"

export const UI_ROOT = resolve(import.meta.dirname, "..")
export const REPO_ROOT = resolve(UI_ROOT, "..")
export const UI_DIST = resolve(UI_ROOT, "dist")
const DEFAULT_MIGRATION_DIR = resolve(REPO_ROOT, "..", "wmah-data", "migration")

export const REDIS_IMAGE =
  process.env.WM_RUNTIME_VAULT_TEST_REDIS_IMAGE || "redis:7.4-alpine"
export const POSTGRES_IMAGE =
  process.env.WM_RUNTIME_VAULT_TEST_POSTGRES_IMAGE || "postgres:17"
export const FLYWAY_IMAGE =
  process.env.WM_RUNTIME_VAULT_TEST_FLYWAY_IMAGE || "flyway/flyway:11"

// --- test-only values: generated for this lane, used nowhere else ---------------------------

export const KEY_PREFIX = "wmahe2e"
export const STREAM_KEY = `${KEY_PREFIX}:vault:audit:stream`
export const PATHS_KEY = `${KEY_PREFIX}:runtime_vault:paths`
export const SESSION_KEY = "admin-ui-e2e-session-key-0123456789abcdef"

export const OPERATORS = {
  alice: "alice e2e password, test only",
  bob: "bob e2e password, also test only",
} as const
export type OperatorName = keyof typeof OPERATORS

export const REDIS_PASSWORDS = {
  root: "rv_root_e2e_pw", // the lane only: read the stream, count paths
  admin: "rv_admin_e2e_pw", // the app's shape: vault keys, the audit stream, ROLE
} as const

export const PG_DATABASE = "wm_db"
export const PG_SUPERUSER_PASSWORD = "pg_root_e2e_pw"
export const PG_APP_ROLE = "wm_user"
export const PG_APP_PASSWORD = "wm_user_e2e_pw"

// The keyless backend also runs with the session cookie's Secure on — the public-port
// deployment's setting, which the same process applies to tunnelled requests — and the
// keyed one with the default (off). The lane reaches both over plain http on loopback,
// the tunnel's shape.
export const KEYLESS_COOKIE_SECURE = true
// The backend's session cookie (config.py SESSION_COOKIE_NAME). The UI never reads it —
// it is HttpOnly — so only the lane needs the name.
export const SESSION_COOKIE_NAME = "wmah_vault_admin_session"

// --- timings ---------------------------------------------------------------------------------

export const READY_TIMEOUT_MS = 120_000
export const FLYWAY_TIMEOUT_MS = 600_000
export const BACKEND_START_TIMEOUT_MS = 60_000
export const POLL_INTERVAL_MS = 250
// How long a test waits for a request it is checking did NOT happen to have landed.
export const SETTLE_MS = 2_000
// PostgreSQL's statement_timeout for each audit statement, set on both backends
// (WMAH_VAULT_ADMIN_AUDIT_STATEMENT_TIMEOUT_MS) so a developer's own value cannot change it.
// The same 15 s as config.py's DEFAULT_AUDIT_STATEMENT_TIMEOUT_MS.
export const AUDIT_STATEMENT_TIMEOUT_MS = 15_000

// --- the running lane ---------------------------------------------------------------------

export type LaneState = {
  keyedUrl: string
  keylessUrl: string
  redisRootUrl: string
  pgContainer: string
  // The keyed backend's HOME, where its throwaway dev master key lives (cliWrite).
  keyedHome: string
}

export function laneState(): LaneState {
  const raw = process.env[LANE_STATE_ENV]
  if (!raw)
    throw new Error(
      `${LANE_STATE_ENV} is unset — run the lane through playwright's global setup`
    )
  return JSON.parse(raw) as LaneState
}

// --- availability ----------------------------------------------------------------------

export function migrationDir(): string {
  const raw = (process.env[MIGRATION_DIR_ENV] ?? "").trim()
  return raw ? resolve(raw) : DEFAULT_MIGRATION_DIR
}

export function laneRequired(): boolean {
  const flag = (process.env[REQUIRE_E2E_ENV] ?? "").trim()
  if (flag === "1") return true
  if (flag === "" || flag === "0") return false
  throw new Error(
    `${REQUIRE_E2E_ENV} must be '1', '0' or unset (got ${JSON.stringify(flag)})`
  )
}

function commandWorks(command: string, args: string[]): boolean {
  const result = spawnSync(command, args, { stdio: "ignore" })
  return result.error === undefined && result.status === 0
}

/** Everything the lane needs that is missing, as sentences; empty when it can run. */
export async function laneProblems(): Promise<string[]> {
  const problems: string[] = []
  if (!commandWorks("docker", ["--version"])) {
    problems.push("docker is not installed")
  } else if (!commandWorks("docker", ["info"])) {
    problems.push("the docker daemon is unavailable")
  }
  if (!commandWorks("uv", ["--version"]))
    problems.push("uv is not installed (the backend runs via `uv run`)")
  const { chromium } = await import("@playwright/test")
  if (!existsSync(chromium.executablePath())) {
    problems.push(
      "the Playwright chromium build is not installed (npx playwright install chromium)"
    )
  }
  const migrations = migrationDir()
  const hasMigrations =
    existsSync(migrations) &&
    readdirSync(migrations).some((name) => /^V.+__.+\.sql$/.test(name))
  if (!hasMigrations)
    problems.push(
      `no wmah-data migrations at ${migrations} (set ${MIGRATION_DIR_ENV})`
    )
  return problems
}

export function uvCacheDir(): string {
  return execFileSync("uv", ["cache", "dir"], { encoding: "utf-8" }).trim()
}
