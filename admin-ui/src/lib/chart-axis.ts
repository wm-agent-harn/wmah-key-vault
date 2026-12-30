// The axes of a chart of counts per time bucket, as pure functions of what it draws.

import { SECONDS_PER_DAY } from "@/lib/audit-range"
import { wallClockOf } from "@/lib/format"

// The round numbers an axis may end on, times a power of ten: half of each is whole too,
// 1 aside, so the middle tick is a count as well.
const AXIS_STEPS = [1, 2, 4, 6, 8, 10] as const

/** The smallest round number `max` fits under; 1 for a chart of nothing. */
export function axisMax(max: number): number {
  if (max <= 1) return 1
  const power = 10 ** Math.floor(Math.log10(max))
  const step = AXIS_STEPS.find((item) => item * power >= max)
  // 10 × the power of ten at or below max is never under it.
  return (step ?? 10) * power
}

/** Whole counts only: 0, the middle where it is one, and the end. */
export function axisTicks(end: number): number[] {
  return end % 2 === 0 ? [0, end / 2, end] : [0, end]
}

export type LinePoint = [x: number, y: number]

/**
 * Each bucket's count as a point of a drawing one unit wide a bucket and `end` high: at the
 * bucket's middle, measured down from the axis' end, as an SVG's y is.
 */
export function linePoints(
  values: readonly number[],
  end: number
): LinePoint[] {
  return values.map((value, index) => [index + 0.5, end - value])
}

/** The points joined in order, as an SVG path; nothing for no points. */
export function linePath(points: readonly LinePoint[]): string {
  return points
    .map(([x, y], index) => `${index === 0 ? "M" : "L"}${x},${y}`)
    .join("")
}

export type BucketLabel = { index: number; text: string }

// A window this long is labelled by its days, a shorter one by the clock.
const DAY_LABELS_MIN_SECONDS = 3 * SECONDS_PER_DAY
// At most about this many labels, so that two never touch at the width the chart has.
const LABELS_MAX = 8

const two = (value: number) => String(value).padStart(2, "0")

/**
 * Which buckets are named under the chart, and how: the first one of each KST day by its
 * date, or, in a window shorter than three days, the clock at a regular step.
 */
export function bucketLabels(
  starts: readonly string[],
  stepSeconds: number
): BucketLabel[] {
  const clocks = starts.map((start) => wallClockOf(Date.parse(start)))
  const gap = Math.ceil(starts.length / LABELS_MAX)
  const byDay = starts.length * stepSeconds >= DAY_LABELS_MIN_SECONDS
  const labels: BucketLabel[] = []
  clocks.forEach((clock, index) => {
    const before = clocks[index - 1]
    const named = byDay
      ? before === undefined
        ? clock.hour === 0 && clock.minute === 0
        : before.day !== clock.day || before.month !== clock.month
      : index % gap === 0
    const last = labels.at(-1)
    if (!named || (last !== undefined && index - last.index < gap)) return
    // A label starts at its bucket's left edge and takes up to `gap` buckets, which is why
    // labels are `gap` apart: one with fewer buckets than that after it would run past the end.
    if (starts.length - index < gap) return
    labels.push({
      index,
      text: byDay
        ? `${two(clock.month)}.${two(clock.day)}`
        : `${two(clock.hour)}:${two(clock.minute)}`,
    })
  })
  return labels
}
