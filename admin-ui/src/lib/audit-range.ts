// The audit screen's search window and conditions, as pure functions of the time they are
// resolved at. The resolved window is held in state and sent as it is, so the screen never
// derives a bound from the clock while it renders.

import { localInputToIso, type AuditFilters } from "@/lib/api"
import {
  AUDIT_OPEN_UNTIL_STEP_SECONDS,
  AUDIT_PRESETS,
  type AuditPresetId,
} from "@/lib/constants"
import { formatTimestamp, timeZoneLabel } from "@/lib/format"

export type AuditRange =
  | { kind: "preset"; id: AuditPresetId }
  // datetime-local input values (browser-local wall-clock time); "" = open.
  | { kind: "custom"; sinceLocal: string; untilLocal: string }

/** ISO instants; `since` "" = from the first row kept. */
export type Bounds = { since: string; until: string }

/** A window as applied: the operator's choice and the bounds it resolved to. */
export type AuditWindow = Bounds & { range: AuditRange }

const MS_PER_SECOND = 1000

function floorTo(epochMs: number, stepSeconds: number): number {
  const step = stepSeconds * MS_PER_SECOND
  return Math.floor(epochMs / step) * step
}

function ceilTo(epochMs: number, stepSeconds: number): number {
  const step = stepSeconds * MS_PER_SECOND
  return Math.ceil(epochMs / step) * step
}

function presetOf(id: AuditPresetId) {
  const preset = AUDIT_PRESETS.find((item) => item.id === id)
  if (preset === undefined) throw new RangeError(`no audit preset ${id}`)
  return preset
}

/**
 * `[floor(now − span, step), ceil(now, step))` on UTC multiples of the step: the whole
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

/** Resolves a choice at `nowMs` — on applying it, and again on every 새로고침. */
export function resolveWindow(range: AuditRange, nowMs: number): AuditWindow {
  const bounds =
    range.kind === "preset"
      ? resolvePreset(range.id, nowMs)
      : customWindow(range.sinceLocal, range.untilLocal, nowMs)
  return { range, ...bounds }
}

export function rangeLabel(range: AuditRange): string {
  return range.kind === "preset" ? presetOf(range.id).label : "직접 지정"
}

/** The window's bounds as the screen states them, in the browser's zone. */
export function describeWindow(window: AuditWindow): string {
  const since = window.since ? formatTimestamp(window.since) : "처음부터"
  const resolvedUntil =
    window.range.kind === "custom" && window.range.untilLocal === ""
      ? " (적용 시각 기준)"
      : ""
  const zone = timeZoneLabel(new Date(window.until))
  return `${since} ~ ${formatTimestamp(window.until)}${resolvedUntil} (${zone})`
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
