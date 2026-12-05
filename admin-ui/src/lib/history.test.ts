import { describe, expect, it } from "vitest"

import { activationHistory, type HistoryEvent } from "@/lib/history"

const VERSIONS = [
  { version: "v1", created_at: "2026-11-01T00:00:00Z" },
  { version: "v2", created_at: "2026-11-02T00:00:00Z" },
]
const NOW = Date.parse("2026-11-10T00:00:00Z")

function event(
  id: string,
  type: "secret_activate" | "secret_deactivate",
  at: string,
  version: string | null,
  prior: string | null
): HistoryEvent {
  return {
    stream_entry_id: id,
    event_type: type,
    occurred_at: at,
    version,
    prior_active_version: prior,
    actor: "bob",
  }
}

// activate v1 → v2 → v1 (back to the older one) → off → v2, served newest first as the
// search returns it.
const EVENTS = [
  event("5-0", "secret_activate", "2026-11-07T00:00:00Z", "v2", null),
  event("4-0", "secret_deactivate", "2026-11-06T00:00:00Z", null, "v1"),
  event("3-0", "secret_activate", "2026-11-05T00:00:00Z", "v1", "v2"),
  event("2-0", "secret_activate", "2026-11-04T00:00:00Z", "v2", "v1"),
  event("1-0", "secret_activate", "2026-11-03T00:00:00Z", "v1", null),
]

describe("activationHistory", () => {
  it("puts the changes in event order and names each", () => {
    const history = activationHistory(
      { events: EVENTS, truncated: false },
      VERSIONS,
      NOW
    )
    expect(history.entries.map((entry) => [entry.kind, entry.version])).toEqual(
      [
        ["activate", "v1"],
        ["activate", "v2"],
        ["rollback", "v1"],
        ["off", null],
        ["activate", "v2"],
      ]
    )
    expect(history.rollbacks.map((entry) => entry.id)).toEqual(["3-0"])
    expect(history.truncated).toBe(false)
  })

  it("gives each version its stretch, the path's off time apart, the last up to the read", () => {
    const history = activationHistory(
      { events: EVENTS, truncated: false },
      VERSIONS,
      NOW
    )
    const ms = (iso: string) => Date.parse(iso)
    expect(history.segments).toEqual([
      {
        version: "v1",
        from: ms("2026-11-03T00:00:00Z"),
        to: ms("2026-11-04T00:00:00Z"),
        rollback: false,
      },
      {
        version: "v2",
        from: ms("2026-11-04T00:00:00Z"),
        to: ms("2026-11-05T00:00:00Z"),
        rollback: false,
      },
      {
        version: "v1",
        from: ms("2026-11-05T00:00:00Z"),
        to: ms("2026-11-06T00:00:00Z"),
        rollback: true,
      },
      {
        version: "v2",
        from: ms("2026-11-07T00:00:00Z"),
        to: NOW,
        rollback: false,
      },
    ])
    expect(history.offs).toEqual([
      { from: ms("2026-11-06T00:00:00Z"), to: ms("2026-11-07T00:00:00Z") },
    ])
  })

  it("orders a tie on occurred_at by the stream id as numbers", () => {
    const at = "2026-11-03T00:00:00Z"
    const history = activationHistory(
      {
        events: [
          event("1700000000000-10", "secret_activate", at, "v2", "v1"),
          event("1700000000000-9", "secret_activate", at, "v1", null),
        ],
        truncated: false,
      },
      VERSIONS,
      NOW
    )
    expect(history.entries.map((entry) => entry.id)).toEqual([
      "1700000000000-9",
      "1700000000000-10",
    ])
  })

  it("takes the prior version from history when the row has none", () => {
    const history = activationHistory(
      {
        events: [
          event("2-0", "secret_activate", "2026-11-05T00:00:00Z", "v1", null),
          event("1-0", "secret_activate", "2026-11-04T00:00:00Z", "v2", null),
        ],
        truncated: false,
      },
      VERSIONS,
      NOW
    )
    expect(history.entries.map((entry) => [entry.kind, entry.prior])).toEqual([
      ["activate", null],
      ["rollback", "v2"],
    ])
  })

  it("carries a truncated read, and is empty with no events", () => {
    const history = activationHistory(
      { events: [], truncated: true },
      VERSIONS,
      NOW
    )
    expect(history).toEqual({
      entries: [],
      segments: [],
      offs: [],
      rollbacks: [],
      truncated: true,
    })
  })
})
