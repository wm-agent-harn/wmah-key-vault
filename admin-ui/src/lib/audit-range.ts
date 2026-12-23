// The audit screen's search window and conditions, as pure functions of the time they are
// resolved at. The resolved window is held in state and sent as it is, so the screen never
// derives a bound from the clock while it renders.

import { localInputToIso, type AuditFilters } from "@/lib/api"
import type { AuditLimits } from "@/lib/api-types"
import {
  ACCESS_RETENTION_DAYS,
  AUDIT_OPEN_UNTIL_STEP_SECONDS,
  AUDIT_PRESETS,
  CUSTOM_BUCKET_STEPS_SECONDS,
  CUSTOM_BUCKETS_MAX,
  DISPLAY_TIME_ZONE_TAG,
  type AuditPresetId,
} from "@/lib/constants"
import { displayZoneOffsetMs, formatTimestamp } from "@/lib/format"

export type AuditRange =
  | { kind: "preset"; id: AuditPresetId }
  // datetime-local input values (KST wall clocks, like every time on screen); "" = open.
  | { kind: "custom"; sinceLocal: string; untilLocal: string }

/** ISO instants; `since` "" = from the first row kept. */
export type Bounds = { since: string; until: string }

/** A window as applied: the operator's choice and the bounds it resolved to. */
export type AuditWindow = Bounds & { range: AuditRange }

const MS_PER_SECOND = 1000
export const SECONDS_PER_DAY = 86400

// Steps are counted on DISPLAY_TIME_ZONE's wall clock, not on UTC's: a 6-hour step starts
// at 00, 06, 12 and 18 o'clock KST. KST is a whole hour ahead of UTC, so a step of a
// minute or an hour falls where it does on UTC's clock.
function floorTo(epochMs: number, stepSeconds: number): number {
  const step = stepSeconds * MS_PER_SECOND
  const offset = displayZoneOffsetMs(epochMs)
  return Math.floor((epochMs + offset) / step) * step - offset
}

function ceilTo(epochMs: number, stepSeconds: number): number {
  const step = stepSeconds * MS_PER_SECOND
  const offset = displayZoneOffsetMs(epochMs)
  return Math.ceil((epochMs + offset) / step) * step - offset
}

export function presetOf(id: AuditPresetId) {
  const preset = AUDIT_PRESETS.find((item) => item.id === id)
  if (preset === undefined) throw new RangeError(`no audit preset ${id}`)
  return preset
}

/**
 * `[floor(now − span, step), ceil(now, step))` on KST multiples of the step: the whole
 * rolling span is inside, so the window is the span or one step longer, and may end up to
 * one step after now.
 */
export function resolvePreset(id: AuditPresetId, nowMs: number): Bounds {
  const { seconds, stepSeconds } = presetOf(id)
  return {
    since: new Date(
      floorTo(nowMs - seconds * MS_PER_SECOND, stepSeconds)
    ).toISOString(),
    until: new Date(ceilTo(nowMs, stepSeconds)).toISOString(),
  }
}

/**
 * 직접 지정: an empty `since` searches from the first row kept; an empty `until` ends at the
 * end of the minute the window is applied in, so the search has one fixed upper bound.
 */
export function customWindow(
  sinceLocal: string,
  untilLocal: string,
  nowMs: number
): Bounds {
  return {
    since: sinceLocal ? localInputToIso(sinceLocal) : "",
    until: untilLocal
      ? localInputToIso(untilLocal)
      : new Date(ceilTo(nowMs, AUDIT_OPEN_UNTIL_STEP_SECONDS)).toISOString(),
  }
}

export type RangeProblem = { field: "since" | "until"; message: string }

/**
 * Why 직접 지정 cannot search these inputs, one problem per field ([] when it can). The
 * browser accepts what this screen cannot name an instant for — a year past 9999, a day the
 * month does not have — so they are refused here, before anything is sent. "" is open.
 */
export function checkCustomRange(
  sinceLocal: string,
  untilLocal: string
): RangeProblem[] {
  const fields = [
    ["since", sinceLocal],
    ["until", untilLocal],
  ] as const
  return fields.flatMap(([field, value]) => {
    if (value === "") return []
    try {
      localInputToIso(value)
      return []
    } catch (error) {
      // localInputToIso refuses with a RangeError; anything else is a bug, not an input.
      if (!(error instanceof RangeError)) throw error
      return [
        {
          field,
          message:
            "날짜와 시각으로 읽을 수 없습니다. 연도는 네 자리, 날짜는 그 달에 있는 날이어야 합니다.",
        },
      ]
    }
  })
}

/** Resolves a choice at `nowMs` — on applying it, and again on every 새로고침. */
export function resolveWindow(range: AuditRange, nowMs: number): AuditWindow {
  const bounds =
    range.kind === "preset"
      ? resolvePreset(range.id, nowMs)
      : customWindow(range.sinceLocal, range.untilLocal, nowMs)
  return { range, ...bounds }
}

/**
 * 직접 지정's bar width: the smallest ladder step, no narrower than the backend's
 * `bucket_min_seconds`, that cuts `[since, until)` into at most CUSTOM_BUCKETS_MAX bars,
 * or the backend's `buckets_max` if that is fewer — past the ladder, whole days. While
 * `bucket_min_seconds` is a ladder step, a window at least that long never gets a step
 * longer than itself.
 */
export function customBucketSeconds(
  sinceMs: number,
  untilMs: number,
  limits: AuditLimits
): number {
  const span = (untilMs - sinceMs) / MS_PER_SECOND
  const most = Math.min(CUSTOM_BUCKETS_MAX, limits.buckets_max)
  for (const step of CUSTOM_BUCKET_STEPS_SECONDS) {
    if (step >= limits.bucket_min_seconds && Math.ceil(span / step) <= most)
      return step
  }
  return Math.ceil(span / most / SECONDS_PER_DAY) * SECONDS_PER_DAY
}

/**
 * The bucket step the histogram reads the window in, or null when it is not drawn: an
 * open `since` (from the first row kept) or a window shorter than the narrowest bucket the
 * backend accepts (`limits`, from the session) — it would refuse it, so nothing is sent.
 */
export function histogramBucketSeconds(
  window: AuditWindow,
  limits: AuditLimits
): number | null {
  if (!window.since || !window.until) return null
  const sinceMs = Date.parse(window.since)
  const untilMs = Date.parse(window.until)
  if (untilMs - sinceMs < limits.bucket_min_seconds * MS_PER_SECOND) return null
  return window.range.kind === "preset"
    ? presetOf(window.range.id).stepSeconds
    : customBucketSeconds(sinceMs, untilMs, limits)
}

/** A bucket's `[start, end)`: one step from its start, the last one cut at `until`. */
export function bucketBounds(
  start: string,
  stepSeconds: number,
  until: string
): Bounds {
  const startMs = Date.parse(start)
  const endMs = Math.min(
    startMs + stepSeconds * MS_PER_SECOND,
    Date.parse(until)
  )
  return {
    since: new Date(startMs).toISOString(),
    until: new Date(endMs).toISOString(),
  }
}

/** Where pruned access rows end: before it only reveals and lifecycle rows are left. */
export function retentionBoundary(nowMs: number): number {
  return nowMs - ACCESS_RETENTION_DAYS * SECONDS_PER_DAY * MS_PER_SECOND
}

export function rangeLabel(range: AuditRange): string {
  return range.kind === "preset" ? presetOf(range.id).label : "직접 지정"
}

/** The window's bounds as the screen states them, in KST. */
export function describeWindow(window: AuditWindow): string {
  const since = window.since ? formatTimestamp(window.since) : "처음부터"
  const resolvedUntil =
    window.range.kind === "custom" && window.range.untilLocal === ""
      ? " (적용 시각 기준)"
      : ""
  return `${since} ~ ${formatTimestamp(window.until)}${resolvedUntil} ${DISPLAY_TIME_ZONE_TAG}`
}

// The search conditions besides the window, in the order the chips show them.
export const CONDITION_FIELDS = [
  "env",
  "service",
  "path",
  "actor",
  "action",
  "operation",
  "result",
] as const
export type ConditionField = (typeof CONDITION_FIELDS)[number]
export type Condition = { field: ConditionField; value: string }

export function appliedConditions(filters: AuditFilters): Condition[] {
  return CONDITION_FIELDS.flatMap((field) => {
    const value = filters[field].trim()
    return value ? [{ field, value }] : []
  })
}
