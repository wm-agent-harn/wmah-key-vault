import { describe, expect, it } from "vitest"

import {
  ACTIVITY_HEIGHT,
  ACTIVITY_SLOTS,
  ACTIVITY_WIDTH,
  activityBars,
  activityLabel,
  activityTicks,
} from "@/components/activity-spark"
import { SPARKLINE_HEIGHT } from "@/components/sparkline"
import { presetOf, resolvePreset } from "@/lib/audit-range"
import {
  ACTIVITY_BAR_MIN,
  ACTIVITY_PLOT_HEIGHT,
  ACTIVITY_SLOT_PITCH,
  LEDGER_SERIES_PRESET,
} from "@/lib/constants"

const PRESET = presetOf(LEDGER_SERIES_PRESET)
const MINUTE_MS = 60_000

describe("activity spark slots", () => {
  it("holds every bucket count the 7일 window resolves to, 28 or 29 (#11)", () => {
    // Every 7 minutes over two days, KST step boundaries included.
    const start = Date.parse("2026-12-10T00:00:00+09:00")
    const counts = new Set<number>()
    for (
      let at = start;
      at < start + 2 * 24 * 60 * MINUTE_MS;
      at += 7 * MINUTE_MS
    ) {
      const window = resolvePreset(LEDGER_SERIES_PRESET, at)
      const spanSeconds =
        (Date.parse(window.until) - Date.parse(window.since)) / 1000
      counts.add(Math.ceil(spanSeconds / PRESET.stepSeconds))
    }
    expect([...counts].sort((a, b) => a - b)).toEqual([28, 29])
    expect(ACTIVITY_SLOTS).toBe(Math.max(...counts))
    expect(ACTIVITY_WIDTH).toBe(ACTIVITY_SLOTS * ACTIVITY_SLOT_PITCH)
  })

  it("is shorter than the overview's sparkline, so a row does not grow for it", () => {
    expect(ACTIVITY_HEIGHT).toBeLessThan(SPARKLINE_HEIGHT)
  })
})

describe("activityBars", () => {
  it("draws a bar only for a bucket with reads, at its slot, up from the baseline", () => {
    const bars = activityBars([0, 2, 0, 4], 4)
    expect(bars.map((bar) => bar.bucket)).toEqual([1, 3])
    for (const bar of bars) {
      expect(bar.x).toBe(bar.bucket * ACTIVITY_SLOT_PITCH)
      expect(Number.isInteger(bar.x)).toBe(true)
      expect(bar.y + bar.height).toBe(ACTIVITY_PLOT_HEIGHT)
    }
    expect(activityBars([0, 0, 0], 1)).toEqual([])
  })

  it("scales every bar on the one max it is given (#13)", () => {
    // One read beside four, on the same scale: a quarter of the height.
    const [one] = activityBars([1], 4)
    const [four] = activityBars([4], 4)
    expect(four.height).toBe(ACTIVITY_PLOT_HEIGHT)
    expect(one.height / four.height).toBe(1 / 4)
    // The same count on a larger shared max is shorter.
    expect(activityBars([1], 2)[0].height).toBeGreaterThan(one.height)
  })

  it("keeps one read visible under a large max", () => {
    const [bar] = activityBars([1], 1000)
    expect(bar.height).toBe(ACTIVITY_BAR_MIN)
  })
})

describe("activityTicks", () => {
  it("marks each bucket with a change once, whatever the count", () => {
    expect(activityTicks([0, 5, 0, 1])).toEqual([
      { bucket: 1, x: 1 * ACTIVITY_SLOT_PITCH },
      { bucket: 3, x: 3 * ACTIVITY_SLOT_PITCH },
    ])
    expect(activityTicks([0, 0])).toEqual([])
  })
})

describe("activityLabel", () => {
  it("says the step, the buckets read and changed, and the largest bucket", () => {
    const reads = [0, 3, 0, 1, ...new Array<number>(25).fill(0)]
    const changes = [1, 0, 0, 2, ...new Array<number>(25).fill(0)]
    expect(
      activityLabel(reads, changes, PRESET.label, PRESET.stepSeconds)
    ).toBe(
      `${PRESET.label} ${PRESET.stepSeconds / 3600}시간 단위 29구간 중 읽힌 구간 2개(최대 3건), 변경된 구간 2개`
    )
    expect(activityLabel([0, 0], [0, 0], "7일", 21600)).toBe(
      "7일 6시간 단위 2구간 중 읽힌 구간 0개(최대 0건), 변경된 구간 0개"
    )
  })
})
