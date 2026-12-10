import { describe, expect, it } from "vitest"

import { EMPTY_AUDIT_FILTERS } from "@/lib/api"
import {
  appliedConditions,
  bucketBounds,
  checkCustomRange,
  customBucketSeconds,
  customWindow,
  describeWindow,
  histogramBucketSeconds,
  rangeLabel,
  resolvePreset,
  resolveWindow,
  retentionBoundary,
} from "@/lib/audit-range"
import type { AuditLimits } from "@/lib/api-types"
import {
  ACCESS_RETENTION_DAYS,
  AUDIT_OPEN_UNTIL_STEP_SECONDS,
  AUDIT_PRESETS,
  CUSTOM_BUCKET_STEPS_SECONDS,
  CUSTOM_BUCKETS_MAX,
} from "@/lib/constants"
import { displayZoneOffsetMs, formatTimestamp } from "@/lib/format"

const NOW = Date.parse("2026-12-05T10:05:30.250Z")

// Where an instant falls on a step of KST's wall clock: 0 on a boundary.
const kstPhase = (epochMs: number, step: number) =>
  (epochMs + displayZoneOffsetMs(epochMs)) % step

describe("resolvePreset", () => {
  it("floors since and ceils until to the step, on KST's clock", () => {
    expect(resolvePreset("1h", NOW)).toEqual({
      since: "2026-12-05T09:05:00.000Z",
      until: "2026-12-05T10:10:00.000Z",
    })
    expect(resolvePreset("24h", NOW)).toEqual({
      since: "2026-12-04T10:00:00.000Z",
      until: "2026-12-05T11:00:00.000Z",
    })
    // 6-hour steps start at 00, 06, 12 and 18 o'clock KST: 18:00 and 00:00 KST here.
    expect(resolvePreset("7d", NOW)).toEqual({
      since: "2026-11-28T09:00:00.000Z",
      until: "2026-12-05T15:00:00.000Z",
    })
  })

  it.each(AUDIT_PRESETS.map((preset) => [preset.id, preset] as const))(
    "%s covers the whole rolling span on KST step boundaries",
    (id, { seconds, stepSeconds }) => {
      const span = seconds * 1000
      const step = stepSeconds * 1000
      // Off a boundary, on one, and one millisecond either side of one.
      const boundary = NOW - kstPhase(NOW, step) + step
      for (const now of [NOW, boundary, boundary - 1, boundary + 1]) {
        const { since, until } = resolvePreset(id, now)
        expect(since).toMatch(/Z$/)
        expect(until).toMatch(/Z$/)
        const sinceMs = Date.parse(since)
        const untilMs = Date.parse(until)
        expect(kstPhase(sinceMs, step)).toBe(0)
        expect(kstPhase(untilMs, step)).toBe(0)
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
  it("reads both inputs as KST and gives them their offset", () => {
    expect(customWindow("2026-12-01T09:00", "2026-12-02T18:30", NOW)).toEqual({
      since: "2026-12-01T00:00:00.000Z",
      until: "2026-12-02T09:30:00.000Z",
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

describe("checkCustomRange", () => {
  it("passes open and readable inputs", () => {
    expect(checkCustomRange("", "")).toEqual([])
    expect(checkCustomRange("2026-12-01T09:00", "2026-12-02T18:30:15")).toEqual(
      []
    )
  })

  it.each([
    ["a five-digit year", "20261-01-01T00:00"],
    ["a day the month does not have", "2026-02-30T00:00"],
    ["no date at all", "x"],
  ])("refuses %s, on the field that holds it", (_case, bad) => {
    expect(checkCustomRange(bad, "").map((problem) => problem.field)).toEqual([
      "since",
    ])
    expect(
      checkCustomRange("2026-12-01T09:00", bad).map((problem) => problem.field)
    ).toEqual(["until"])
    expect(checkCustomRange(bad, bad).map((problem) => problem.field)).toEqual([
      "since",
      "until",
    ])
    // What it refuses is what applying it would have thrown on.
    expect(() => customWindow(bad, "", NOW)).toThrow(RangeError)
  })

  it("says why", () => {
    const [problem] = checkCustomRange("20261-01-01T00:00", "")
    expect(problem.message).toContain("연도는 네 자리")
    expect(problem.message).toContain("그 달에 있는 날")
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
  it("states both bounds in KST", () => {
    const window = resolveWindow({ kind: "preset", id: "24h" }, NOW)
    expect(describeWindow(window)).toBe(
      "2026. 12. 04. 19:00:00 ~ 2026. 12. 05. 20:00:00 (KST)"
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

const MINUTE = 60_000
const DAY = 86_400_000
// The session's audit_limits as the backend serves them today (admin/config.py).
const LIMITS: AuditLimits = { bucket_min_seconds: 60, buckets_max: 200 }

describe("customBucketSeconds", () => {
  // Every span from one minute to two years: on the ladder's edges, either side of them,
  // and in between.
  const spans = [
    MINUTE,
    MINUTE + 1,
    48 * MINUTE,
    48 * MINUTE + 1,
    49 * MINUTE,
    ...CUSTOM_BUCKET_STEPS_SECONDS.flatMap((step) =>
      [-1, 0, 1].map((delta) => step * CUSTOM_BUCKETS_MAX * 1000 + delta)
    ),
    7 * DAY,
    100 * DAY,
    365 * DAY,
    2 * 365 * DAY,
  ]

  it.each(spans)("cuts %i ms into at most CUSTOM_BUCKETS_MAX bars", (span) => {
    const step = customBucketSeconds(NOW - span, NOW, LIMITS)
    expect(Math.ceil(span / (step * 1000))).toBeLessThanOrEqual(
      CUSTOM_BUCKETS_MAX
    )
    expect(CUSTOM_BUCKETS_MAX).toBeLessThanOrEqual(LIMITS.buckets_max)
    // Never narrower than the backend accepts, never longer than the window.
    expect(step).toBeGreaterThanOrEqual(LIMITS.bucket_min_seconds)
    expect(step * 1000).toBeLessThanOrEqual(span)
    // Enough bars to read once the window is long enough for them.
    if (span >= 48 * MINUTE) {
      expect(Math.ceil(span / (step * 1000))).toBeGreaterThanOrEqual(20)
    }
  })

  it("takes the smallest step that fits", () => {
    expect(customBucketSeconds(NOW - 48 * MINUTE, NOW, LIMITS)).toBe(60)
    expect(customBucketSeconds(NOW - 49 * MINUTE, NOW, LIMITS)).toBe(120)
    expect(customBucketSeconds(NOW - DAY, NOW, LIMITS)).toBe(1800)
  })

  it("steps whole days past the ladder", () => {
    const step = customBucketSeconds(NOW - 2 * 365 * DAY, NOW, LIMITS)
    expect(step % 86400).toBe(0)
    expect(step).toBeGreaterThan(CUSTOM_BUCKET_STEPS_SECONDS.at(-1) ?? 0)
  })

  // A backend that allows fewer buckets than the ladder's CUSTOM_BUCKETS_MAX.
  const fewer: AuditLimits = { ...LIMITS, buckets_max: 10 }

  it.each(spans)(
    "cuts %i ms into no more bars than the session's buckets_max",
    (span) => {
      expect(fewer.buckets_max).toBeLessThan(CUSTOM_BUCKETS_MAX)
      const step = customBucketSeconds(NOW - span, NOW, fewer)
      expect(Math.ceil(span / (step * 1000))).toBeLessThanOrEqual(
        fewer.buckets_max
      )
    }
  )

  it("never steps narrower than the session's bucket_min_seconds", () => {
    const wider: AuditLimits = { ...LIMITS, bucket_min_seconds: 300 }
    for (const span of spans) {
      expect(
        customBucketSeconds(NOW - span, NOW, wider)
      ).toBeGreaterThanOrEqual(wider.bucket_min_seconds)
    }
    expect(customBucketSeconds(NOW - 48 * MINUTE, NOW, wider)).toBe(300)
  })
})

describe("histogramBucketSeconds", () => {
  it("reads a preset in its own step", () => {
    for (const preset of AUDIT_PRESETS) {
      expect(
        histogramBucketSeconds(
          resolveWindow({ kind: "preset", id: preset.id }, NOW),
          LIMITS
        )
      ).toBe(preset.stepSeconds)
    }
  })

  it("reads 직접 지정 on the ladder", () => {
    const window = resolveWindow(
      { kind: "custom", sinceLocal: "2026-12-01T09:00", untilLocal: "" },
      NOW
    )
    expect(histogramBucketSeconds(window, LIMITS)).toBe(
      customBucketSeconds(
        Date.parse(window.since),
        Date.parse(window.until),
        LIMITS
      )
    )
  })

  it("draws nothing with an open since", () => {
    expect(
      histogramBucketSeconds(
        resolveWindow({ kind: "custom", sinceLocal: "", untilLocal: "" }, NOW),
        LIMITS
      )
    ).toBeNull()
  })

  it("draws nothing for a window under the narrowest bucket, or one that ends before it starts", () => {
    const at = (iso: string) => ({
      range: { kind: "custom", sinceLocal: "x", untilLocal: "x" } as const,
      since: "2026-12-05T10:00:00.000Z",
      until: iso,
    })
    expect(LIMITS.bucket_min_seconds).toBe(60)
    expect(
      histogramBucketSeconds(at("2026-12-05T10:00:59.999Z"), LIMITS)
    ).toBeNull()
    expect(
      histogramBucketSeconds(at("2026-12-05T09:00:00.000Z"), LIMITS)
    ).toBeNull()
    expect(histogramBucketSeconds(at("2026-12-05T10:01:00.000Z"), LIMITS)).toBe(
      60
    )
    // The narrowest bucket is the session's, not a number of the UI's own.
    const wider: AuditLimits = { ...LIMITS, bucket_min_seconds: 120 }
    expect(
      histogramBucketSeconds(at("2026-12-05T10:01:59.999Z"), wider)
    ).toBeNull()
    expect(histogramBucketSeconds(at("2026-12-05T10:02:00.000Z"), wider)).toBe(
      120
    )
  })
})

describe("bucketBounds", () => {
  it("is one step from its start", () => {
    expect(
      bucketBounds("2026-12-05T10:00:00+00:00", 3600, "2026-12-05T12:00:00Z")
    ).toEqual({
      since: "2026-12-05T10:00:00.000Z",
      until: "2026-12-05T11:00:00.000Z",
    })
  })

  it("cuts the last one at until", () => {
    expect(
      bucketBounds("2026-12-05T11:00:00Z", 3600, "2026-12-05T11:20:00Z")
    ).toEqual({
      since: "2026-12-05T11:00:00.000Z",
      until: "2026-12-05T11:20:00.000Z",
    })
  })
})

describe("retentionBoundary", () => {
  it("is ACCESS_RETENTION_DAYS before now", () => {
    expect(ACCESS_RETENTION_DAYS).toBe(90)
    const boundary = retentionBoundary(NOW)
    expect(NOW - boundary).toBe(ACCESS_RETENTION_DAYS * DAY)
    // A window from 89 days back is inside it; one from 100 days back is not.
    expect(NOW - 89 * DAY).toBeGreaterThan(boundary)
    expect(NOW - 100 * DAY).toBeLessThan(boundary)
  })
})
