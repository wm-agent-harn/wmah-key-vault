import { OWN_SERVICE_SEGMENT, ROTATION_AGE_WARN_DAYS } from "@/lib/constants"

/** `<env>/wmah-vault-admin/<NAME>` — the app's own secrets, applied at its next restart. */
export function isOwnSecretPath(path: string | null): boolean {
  return path !== null && path.split("/")[1] === OWN_SERVICE_SEGMENT
}

export function isOwnSecretService(service: string): boolean {
  return service.trim() === OWN_SERVICE_SEGMENT
}

const TIMESTAMP_FORMAT = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
})

export function formatTimestamp(iso: string | null): string {
  if (iso === null) return "—"
  const instant = new Date(iso)
  return Number.isNaN(instant.getTime())
    ? iso
    : TIMESTAMP_FORMAT.format(instant)
}

const CLOCK_FORMAT = new Intl.DateTimeFormat("ko-KR", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
})

/** `09:14:27` — the time of day an epoch-milliseconds instant falls on, browser-local. */
export function formatClock(epochMs: number): string {
  return CLOCK_FORMAT.format(new Date(epochMs))
}

const STAMP_FORMAT = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
})

function sameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

/**
 * When a screen was read: `09:14:27` on the day it is shown, `2026. 12. 03. 09:14:27`
 * once that day is over, judged at `now` (when the stamp mounts) — a screen opened the
 * next day from cached data must not pass yesterday's read off as today's. A stamp left
 * on screen across midnight is not re-judged until the screen reads again. Browser-local,
 * like every time on screen.
 */
export function formatReadStamp(readAt: number, now: number): string {
  const read = new Date(readAt)
  return sameLocalDay(read, new Date(now))
    ? formatClock(readAt)
    : STAMP_FORMAT.format(read)
}

const ZONE_FORMAT = new Intl.DateTimeFormat("ko-KR", { timeZoneName: "short" })

/**
 * The time zone as the screen names it (`GMT+9`, `UTC`) at the instant `at`. Times are
 * shown in the browser's zone, so the label is read from it rather than assumed;
 * `timeZone` (IANA) names another zone instead.
 */
export function timeZoneLabel(
  at: Date = new Date(),
  timeZone?: string
): string {
  const format =
    timeZone === undefined
      ? ZONE_FORMAT
      : new Intl.DateTimeFormat("ko-KR", { timeZoneName: "short", timeZone })
  return (
    format.formatToParts(at).find((part) => part.type === "timeZoneName")
      ?.value ?? ""
  )
}

/**
 * The zone label for a column of times: the zone of the newest instant shown (a zone's
 * offset can change across the rows, e.g. at a DST switch), or of now when none is.
 */
export function timeHeadLabel(
  instants: readonly (string | null)[],
  timeZone?: string
): string {
  let newest: number | null = null
  for (const iso of instants) {
    if (iso === null) continue
    const at = new Date(iso).getTime()
    if (!Number.isNaN(at) && (newest === null || at > newest)) newest = at
  }
  return timeZoneLabel(
    newest === null ? new Date() : new Date(newest),
    timeZone
  )
}

export type VersionState = "active" | "previous" | "pending" | "past"

/**
 * What `version` is to its path: the active one; the one active just before it (the
 * non-active version activated last); one never activated; or one activated once and
 * since replaced. An activation stamps its version's `activated_at` and never clears it
 * (store.py ACTIVATE_VERSION_LUA), so the detail response alone decides this — runbook §4
 * step 2 reads the version table the same way. With the path switched off, the version
 * activated last is the previous one: it is the one that was switched off. Ties on
 * `activated_at` go to the later `created_at`, then the later version name.
 */
type VersionTimes = {
  version: string
  created_at: string
  activated_at: string | null
}

export function versionState(
  versions: readonly VersionTimes[],
  activeVersion: string | null,
  version: string
): VersionState {
  if (version === activeVersion) return "active"
  const self = versions.find((item) => item.version === version)
  if (self === undefined || self.activated_at === null) return "pending"
  let previous: VersionTimes | null = null
  for (const item of versions) {
    if (item.version === activeVersion || item.activated_at === null) continue
    if (previous === null || activatedLater(item, previous)) previous = item
  }
  return previous?.version === version ? "previous" : "past"
}

function activatedLater(a: VersionTimes, b: VersionTimes): boolean {
  const activated =
    Date.parse(a.activated_at ?? "") - Date.parse(b.activated_at ?? "")
  if (activated !== 0) return activated > 0
  const created = Date.parse(a.created_at) - Date.parse(b.created_at)
  if (created !== 0) return created > 0
  return a.version > b.version
}

/** Whether activating `target` goes back to a version created before the active one. */
export function isRollback(
  versions: { version: string; created_at: string }[],
  activeVersion: string | null,
  target: string
): boolean {
  if (activeVersion === null) return false
  const active = versions.find((item) => item.version === activeVersion)
  const candidate = versions.find((item) => item.version === target)
  if (!active || !candidate) return false
  return candidate.created_at < active.created_at
}

const MS_PER_DAY = 86_400_000

/**
 * 활성 후 경과일: whole days from the active version's activation to `readAtMs` (the read
 * the screen shows), never below 0 (a clock behind the server's). A rollback re-stamps the
 * version it returns to, so it starts the count again. No activation → null.
 */
export function rotationAgeDays(
  activatedAt: string | null,
  readAtMs: number
): number | null {
  if (activatedAt === null) return null
  const activated = Date.parse(activatedAt)
  if (Number.isNaN(activated)) return null
  return Math.max(0, Math.floor((readAtMs - activated) / MS_PER_DAY))
}

/** More than ROTATION_AGE_WARN_DAYS whole days: 90 is fine, 91 is past it. */
export function rotationAgeWarn(days: number | null): boolean {
  return days !== null && days > ROTATION_AGE_WARN_DAYS
}
