import { describe, expect, it } from "vitest"

import {
  axisMax,
  axisTicks,
  bucketLabels,
  linePath,
  linePoints,
} from "@/lib/chart-axis"
import { formatTimestamp } from "@/lib/format"

const HOUR_MS = 3_600_000

/** `count` bucket starts of `stepHours` each, from a KST wall clock. */
function startsFrom(first: string, stepHours: number, count: number): string[] {
  return Array.from({ length: count }, (_, index) =>
    new Date(Date.parse(first) + index * stepHours * HOUR_MS).toISOString()
  )
}

describe("axisMax", () => {
  it.each([
    [0, 1],
    [1, 1],
    [2, 2],
    [3, 4],
    [5, 6],
    [10, 10],
    [11, 20],
    [41, 60],
    [99, 100],
    [100, 100],
    [101, 200],
    [4128, 6000],
  ])("fits %i under %i", (max, end) => {
    expect(axisMax(max)).toBe(end)
  })

  it("is never under the largest count, and its ticks are whole counts up to it", () => {
    for (let max = 0; max <= 1200; max++) {
      const end = axisMax(max)
      expect(end).toBeGreaterThanOrEqual(max)
      const ticks = axisTicks(end)
      expect(ticks[0]).toBe(0)
      expect(ticks.at(-1)).toBe(end)
      expect(ticks.every(Number.isInteger), String(end)).toBe(true)
    }
  })
})

describe("linePoints and linePath", () => {
  it("sets each count at its bucket's middle, down from the axis' end, and joins them in order", () => {
    // One bucket: a point and nothing to join.
    expect(linePoints([3], 4)).toEqual([[0.5, 1]])
    expect(linePath(linePoints([3], 4))).toBe("M0.5,1")
    // Several: 0 on the axis' line, the end at the drawing's top.
    const points = linePoints([0, 2, 4, 1], 4)
    expect(points).toEqual([
      [0.5, 4],
      [1.5, 2],
      [2.5, 0],
      [3.5, 3],
    ])
    expect(linePath(points)).toBe("M0.5,4L1.5,2L2.5,0L3.5,3")
    // No bucket: no point, and no path at all.
    expect(linePoints([], 4)).toEqual([])
    expect(linePath([])).toBe("")
  })
})

describe("bucketLabels", () => {
  it("names each KST day of a week at its first bucket", () => {
    // 06:00 KST on the 10th: that day's first bucket is before the window, so it has no name.
    // The 17th starts 2 buckets from the end, too near for its name to fit (test below).
    const starts = startsFrom("2026-12-10T06:00:00+09:00", 6, 29)
    const labels = bucketLabels(starts, 21600)
    expect(labels.map((label) => label.text)).toEqual([
      "12.11",
      "12.12",
      "12.13",
      "12.14",
      "12.15",
      "12.16",
    ])
    for (const { index } of labels)
      expect(formatTimestamp(starts[index])).toMatch(/ 00:00:00$/)
  })

  it("gives a month and a day of one digit two, as the period text does", () => {
    // The week across the new year, laid out as the one above: 06:00 KST on the 29th.
    const starts = startsFrom("2026-12-29T06:00:00+09:00", 6, 29)
    expect(bucketLabels(starts, 21600).map((label) => label.text)).toEqual([
      "12.30",
      "12.31",
      "01.01",
      "01.02",
      "01.03",
      "01.04",
    ])
  })

  it("names a day that no bucket starts at midnight of, at its first bucket", () => {
    const starts = startsFrom("2026-12-10T10:00:00+09:00", 6, 28)
    const labels = bucketLabels(starts, 21600)
    expect(labels[0].text).toBe("12.11")
    expect(formatTimestamp(starts[labels[0].index])).toBe(
      "2026. 12. 11. 04:00:00"
    )
  })

  it("gives the clock at a regular step in a window of a day", () => {
    const starts = startsFrom("2026-12-16T11:00:00+09:00", 1, 25)
    expect(bucketLabels(starts, 3600).map((label) => label.text)).toEqual([
      "11:00",
      "15:00",
      "19:00",
      "23:00",
      "03:00",
      "07:00",
    ])
  })

  it("keeps names apart and off the end, however the window is cut", () => {
    for (const [stepHours, count] of [
      [1, 25],
      [2, 48],
      [6, 29],
      [24, 48],
      [48, 46],
      [1, 1],
      [12, 7],
    ]) {
      const starts = startsFrom("2026-12-01T00:00:00+09:00", stepHours, count)
      const labels = bucketLabels(starts, stepHours * 3600)
      const gap = Math.ceil(count / 8)
      expect(labels.length, `${stepHours}h × ${count}`).toBeGreaterThan(0)
      labels.forEach(({ index }, at) => {
        if (at > 0)
          expect(index - labels[at - 1].index).toBeGreaterThanOrEqual(gap)
        expect(count - index).toBeGreaterThanOrEqual(gap)
      })
    }
  })

  it("leaves out a day that starts too near the window's end for its name to fit", () => {
    // A week of 29 buckets whose last day starts 2 buckets from the end: at 400 px its
    // name ran past the card (it happens every day from 06:00 to 12:00 KST).
    const starts = startsFrom("2026-12-17T06:00:00+09:00", 6, 29)
    expect(formatTimestamp(starts[27])).toBe("2026. 12. 24. 00:00:00")
    const labels = bucketLabels(starts, 21600)
    expect(labels.map((label) => label.text)).not.toContain("12.24")
    expect(labels.at(-1)).toEqual({ index: 23, text: "12.23" })
  })
})
