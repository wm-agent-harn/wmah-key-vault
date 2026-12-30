import {
  DISPLAY_TIME_ZONE,
  OWN_SERVICE_SEGMENT,
  ROTATION_AGE_WARN_DAYS,
} from "@/lib/constants"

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
  hourCycle: "h23",
  timeZone: DISPLAY_TIME_ZONE,
})

/** `2026. 12. 03. 09:14:27` — an instant in KST, like every time on screen. */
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
  timeZone: DISPLAY_TIME_ZONE,
})

/** `09:14:27` — the time of day an epoch-milliseconds instant falls on, in KST. */
export function formatClock(epochMs: number): string {
  return CLOCK_FORMAT.format(new Date(epochMs))
}

/** A wall clock in DISPLAY_TIME_ZONE; `month` counts from 1. */
export type WallClock = {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

const WALL_CLOCK_FORMAT = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  second: "numeric",
  hourCycle: "h23",
  timeZone: DISPLAY_TIME_ZONE,
})

/** The wall clock an instant shows in DISPLAY_TIME_ZONE. */
export function wallClockOf(epochMs: number): WallClock {
  const parts = new Map(
    WALL_CLOCK_FORMAT.formatToParts(new Date(epochMs)).map((part) => [
      part.type,
      Number(part.value),
    ])
  )
  const field = (type: Intl.DateTimeFormatPartTypes) => parts.get(type) ?? NaN
  return {
    year: field("year"),
    month: field("month"),
    day: field("day"),
    hour: field("hour"),
    minute: field("minute"),
    second: field("second"),
  }
}

/**
 * `2026.12.19 03:04 – 12.26 03:04` — a span's two bounds in KST: the year once, on the
 * right only when it is another year, and a bound's seconds only when it has some. No start
 * (null) is `처음`, and the end then carries its year.
 */
export function formatSpan(since: string | null, until: string): string {
  const two = (value: number) => String(value).padStart(2, "0")
  const stamp = (clock: WallClock, withYear: boolean) =>
    `${withYear ? `${clock.year}.` : ""}${two(clock.month)}.${two(clock.day)} ` +
    `${two(clock.hour)}:${two(clock.minute)}` +
    (clock.second === 0 ? "" : `:${two(clock.second)}`)
  const end = wallClockOf(Date.parse(until))
  if (since === null) return `처음 – ${stamp(end, true)}`
  const start = wallClockOf(Date.parse(since))
  return `${stamp(start, true)} – ${stamp(end, end.year !== start.year)}`
}

function asUtcMs(clock: WallClock): number {
  // Set field by field: Date.UTC would read the years 0–99 as 1900–1999.
  const at = new Date(0)
  at.setUTCFullYear(clock.year, clock.month - 1, clock.day)
  at.setUTCHours(clock.hour, clock.minute, clock.second, 0)
  return at.getTime()
}

const MS_PER_SECOND = 1000

/** How far DISPLAY_TIME_ZONE's wall clock is ahead of UTC at an instant. */
export function displayZoneOffsetMs(epochMs: number): number {
  // The wall clock is read to the second, so the instant is cut to it as well.
  const whole = Math.floor(epochMs / MS_PER_SECOND) * MS_PER_SECOND
  return asUtcMs(wallClockOf(whole)) - whole
}

/**
 * The instant a DISPLAY_TIME_ZONE wall clock names, or NaN when it names none (a day the
 * month does not have, an hour past 23). The offset is read at a first guess and again at
 * the corrected instant, so a zone whose offset changes is followed too.
 */
export function instantOfWallClock(clock: WallClock): number {
  const local = asUtcMs(clock)
  const instant =
    local - displayZoneOffsetMs(local - displayZoneOffsetMs(local))
  const shown = wallClockOf(instant)
  const same = (Object.keys(clock) as (keyof WallClock)[]).every(
    (key) => shown[key] === clock[key]
  )
  return same ? instant : NaN
}

function sameDisplayDay(a: number, b: number): boolean {
  const [x, y] = [wallClockOf(a), wallClockOf(b)]
  return x.year === y.year && x.month === y.month && x.day === y.day
}

/**
 * When a screen was read: `09:14:27` on the day it is shown, `2026. 12. 03. 09:14:27`
 * once that day is over, judged at `now` (when the stamp mounts) — a screen opened the
 * next day from cached data must not pass yesterday's read off as today's. A stamp left
 * on screen across midnight is not re-judged until the screen reads again. The day is
 * KST's, like every time on screen.
 */
export function formatReadStamp(readAt: number, now: number): string {
  return sameDisplayDay(readAt, now)
    ? formatClock(readAt)
    : TIMESTAMP_FORMAT.format(new Date(readAt))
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
