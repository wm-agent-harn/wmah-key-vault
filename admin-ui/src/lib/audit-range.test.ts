import { describe, expect, it } from "vitest"

import { EMPTY_AUDIT_FILTERS, localInputToIso } from "@/lib/api"
import {
  appliedConditions,
  customWindow,
  describeWindow,
  rangeLabel,
  resolvePreset,
  resolveWindow,
} from "@/lib/audit-range"
import { AUDIT_OPEN_UNTIL_STEP_SECONDS, AUDIT_PRESETS } from "@/lib/constants"
import { formatTimestamp, timeZoneLabel } from "@/lib/format"

const NOW = Date.parse("2026-12-05T10:05:30.250Z")

describe("resolvePreset", () => {
  it("floors since and ceils until to the step", () => {
    expect(resolvePreset("1h", NOW)).toEqual({
      since: "2026-12-05T09:05:00.000Z",
      until: "2026-12-05T10:10:00.000Z",
    })
    expect(resolvePreset("24h", NOW)).toEqual({
      since: "2026-12-04T10:00:00.000Z",
      until: "2026-12-05T11:00:00.000Z",
    })
    expect(resolvePreset("7d", NOW)).toEqual({
      since: "2026-11-28T06:00:00.000Z",
      until: "2026-12-05T12:00:00.000Z",
    })
  })

  it.each(AUDIT_PRESETS.map((preset) => [preset.id, preset] as const))(
    "%s covers the whole rolling span on step boundaries",
    (id, { seconds, stepSeconds }) => {
      const span = seconds * 1000
      const step = stepSeconds * 1000
      // Off a boundary, on one, and one millisecond either side of one.
      const boundary = Math.ceil(NOW / step) * step
      for (const now of [NOW, boundary, boundary - 1, boundary + 1]) {
        const { since, until } = resolvePreset(id, now)
        expect(since).toMatch(/Z$/)
        expect(until).toMatch(/Z$/)
        const sinceMs = Date.parse(since)
        const untilMs = Date.parse(until)
        expect(sinceMs % step).toBe(0)
        expect(untilMs % step).toBe(0)
        expect(sinceMs).toBeLessThanOrEqual(now - span)
        expect(untilMs).toBeGreaterThanOrEqual(now)
        expect([span, span + step]).toContain(untilMs - sinceMs)
      }
    }
  )

  it("is exactly the span when now is on a step boundary", () => {
    const now = Date.parse("2026-12-05T10:00:00.000Z")
    expect(resolvePreset("24h", now)).toEqual({
      since: "2026-12-04T10:00:00.000Z",
      until: "2026-12-05T10:00:00.000Z",
    })
  })
})

describe("customWindow", () => {
  it("gives both inputs their offset", () => {
    expect(customWindow("2026-12-01T09:00", "2026-12-02T18:30", NOW)).toEqual({
      since: localInputToIso("2026-12-01T09:00"),
      until: localInputToIso("2026-12-02T18:30"),
    })
  })

  it("leaves an empty since open and ends an empty until at the end of the minute", () => {
    expect(AUDIT_OPEN_UNTIL_STEP_SECONDS).toBe(60)
    expect(customWindow("", "", NOW)).toEqual({
      since: "",
      until: "2026-12-05T10:06:00.000Z",
    })
  })

  it("refuses an input it cannot read", () => {
    expect(() => customWindow("not a time", "", NOW)).toThrow(RangeError)
  })
})

describe("resolveWindow", () => {
  it("keeps the choice beside the bounds it resolved to", () => {
    const range = { kind: "preset", id: "24h" } as const
    expect(resolveWindow(range, NOW)).toEqual({
      range,
      ...resolvePreset("24h", NOW),
    })
  })

  it("resolves an open until again at a later time", () => {
    const range = { kind: "custom", sinceLocal: "", untilLocal: "" } as const
    const later = NOW + 2 * 60_000
    expect(resolveWindow(range, later).until).toBe("2026-12-05T10:08:00.000Z")
  })
})

describe("describeWindow", () => {
  it("states both bounds and the zone", () => {
    const window = resolveWindow({ kind: "preset", id: "24h" }, NOW)
    expect(describeWindow(window)).toBe(
      `${formatTimestamp(window.since)} ~ ${formatTimestamp(window.until)} (${timeZoneLabel(new Date(window.until))})`
    )
  })

  it("says an empty since starts at the first row kept", () => {
    const window = resolveWindow(
      { kind: "custom", sinceLocal: "", untilLocal: "2026-12-02T18:30" },
      NOW
    )
    expect(describeWindow(window)).toMatch(/^처음부터 ~ /)
    expect(describeWindow(window)).not.toContain("적용 시각 기준")
  })

  it("marks an until it resolved itself", () => {
    const window = resolveWindow(
      { kind: "custom", sinceLocal: "2026-12-01T09:00", untilLocal: "" },
      NOW
    )
    expect(describeWindow(window)).toContain(
      `${formatTimestamp("2026-12-05T10:06:00.000Z")} (적용 시각 기준)`
    )
  })
})

describe("rangeLabel", () => {
  it("names presets and 직접 지정", () => {
    expect(rangeLabel({ kind: "preset", id: "7d" })).toBe("7일")
    expect(rangeLabel({ kind: "custom", sinceLocal: "", untilLocal: "" })).toBe(
      "직접 지정"
    )
  })
})

describe("appliedConditions", () => {
  it("lists the non-empty conditions in field order, trimmed, without the window", () => {
    expect(
      appliedConditions({
        ...EMPTY_AUDIT_FILTERS,
        operation: "reveal",
        actor: " alice ",
        env: "",
        since: "2026-12-04T10:00:00.000Z",
        until: "2026-12-05T11:00:00.000Z",
      })
    ).toEqual([
      { field: "actor", value: "alice" },
      { field: "operation", value: "reveal" },
    ])
  })

  it("is empty with no condition", () => {
    expect(appliedConditions(EMPTY_AUDIT_FILTERS)).toEqual([])
  })
})
