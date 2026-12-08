// A path's activation history from its lifecycle audit rows (secret_activate and
// secret_deactivate, which the projection keeps for good): which version was active when,
// when the path was off, and which activations went back to an older version.

import type { AuditItem } from "@/lib/api-types"
import { isRollback } from "@/lib/format"

export type HistoryEvent = Pick<
  AuditItem,
  | "stream_entry_id"
  | "event_type"
  | "occurred_at"
  | "version"
  | "prior_active_version"
  | "actor"
>

export type HistoryEntry = {
  id: string
  kind: "activate" | "rollback" | "off"
  at: string
  // The version made active (null for a switch-off) and the one it replaced.
  version: string | null
  prior: string | null
  actor: string | null
}

/** One version's time as the active one, in epoch ms; `to` is the next change or now. */
export type Segment = {
  version: string
  from: number
  to: number
  rollback: boolean
}

export type History = {
  entries: HistoryEntry[]
  segments: Segment[]
  // Times with no version active.
  offs: { from: number; to: number }[]
  rollbacks: HistoryEntry[]
  // The read stopped at its page cap, so the oldest changes are missing.
  truncated: boolean
}

const STREAM_ID = /^(\d+)-(\d+)$/

/** Redis stream ids order by time then sequence, as numbers; anything else as text. */
function compareEntryIds(a: string, b: string): number {
  const left = STREAM_ID.exec(a)
  const right = STREAM_ID.exec(b)
  if (left && right) {
    // Milliseconds since the epoch and a sequence number: both exact as doubles.
    return (
      Number(left[1]) - Number(right[1]) || Number(left[2]) - Number(right[2])
    )
  }
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * The history in event order — `(occurred_at, stream_entry_id)`, the projection's own
 * order — measured up to `nowMs`. An activation is a rollback when it goes to a version
 * created before the one it replaced (`isRollback`, as the versions table decides it).
 */
export function activationHistory(
  read: { events: readonly HistoryEvent[]; truncated: boolean },
  versions: readonly { version: string; created_at: string }[],
  nowMs: number
): History {
  const events = [...read.events].sort(
    (a, b) =>
      Date.parse(a.occurred_at) - Date.parse(b.occurred_at) ||
      compareEntryIds(a.stream_entry_id, b.stream_entry_id)
  )
  const entries: HistoryEntry[] = []
  const segments: Segment[] = []
  const offs: { from: number; to: number }[] = []
  let current: string | null = null
  let open:
    { kind: "on"; segment: Segment } | { kind: "off"; from: number } | null =
    null

  function close(at: number) {
    if (open?.kind === "on") segments.push({ ...open.segment, to: at })
    if (open?.kind === "off") offs.push({ from: open.from, to: at })
    open = null
  }

  for (const event of events) {
    const at = Date.parse(event.occurred_at)
    const prior = event.prior_active_version ?? current
    if (event.event_type === "secret_activate" && event.version !== null) {
      const rollback = isRollback([...versions], prior, event.version)
      entries.push({
        id: event.stream_entry_id,
        kind: rollback ? "rollback" : "activate",
        at: event.occurred_at,
        version: event.version,
        prior,
        actor: event.actor,
      })
      close(at)
      open = {
        kind: "on",
        segment: { version: event.version, from: at, to: at, rollback },
      }
      current = event.version
    } else if (event.event_type === "secret_deactivate") {
      entries.push({
        id: event.stream_entry_id,
        kind: "off",
        at: event.occurred_at,
        version: null,
        prior,
        actor: event.actor,
      })
      close(at)
      open = { kind: "off", from: at }
      current = null
    }
  }
  // The change still in force lasts until the read; never before it began.
  const last = events.at(-1)
  close(
    last === undefined ? nowMs : Math.max(nowMs, Date.parse(last.occurred_at))
  )
  return {
    entries,
    segments,
    offs,
    rollbacks: entries.filter((entry) => entry.kind === "rollback"),
    truncated: read.truncated,
  }
}
