import { presetOf } from "@/lib/audit-range"
import {
  ACTIVITY_BAR_MIN,
  ACTIVITY_BAR_WIDTH,
  ACTIVITY_BASELINE_HEIGHT,
  ACTIVITY_KEY_SLOTS,
  ACTIVITY_PLOT_HEIGHT,
  ACTIVITY_SLOT_PITCH,
  ACTIVITY_TICK_GAP,
  ACTIVITY_TICK_HEIGHT,
  LEDGER_SERIES_PRESET,
} from "@/lib/constants"

const SECONDS_PER_HOUR = 3600
const PRESET = presetOf(LEDGER_SERIES_PRESET)

// A slot for every bucket the preset's window can hold: resolvePreset makes the window the
// span or one step longer, so 7일 reads 28 or 29 buckets (#11) and both draw at one width.
export const ACTIVITY_SLOTS = Math.ceil(
  (PRESET.seconds + PRESET.stepSeconds) / PRESET.stepSeconds
)
export const ACTIVITY_WIDTH = ACTIVITY_SLOTS * ACTIVITY_SLOT_PITCH
export const ACTIVITY_HEIGHT =
  ACTIVITY_PLOT_HEIGHT + ACTIVITY_TICK_GAP + ACTIVITY_TICK_HEIGHT

export type ActivityLevel = "group" | "path"

export type ActivityBar = {
  bucket: number
  x: number
  y: number
  height: number
}

/**
 * A bar for each bucket with reads, on its level's shared scale `max` (#13): its height in
 * proportion, never under ACTIVITY_BAR_MIN, so one read stays visible under a large max. A
 * bucket without reads draws nothing.
 */
export function activityBars(
  reads: readonly number[],
  max: number
): ActivityBar[] {
  return reads.flatMap((count, bucket) => {
    if (count === 0) return []
    const height = Math.max(
      ACTIVITY_BAR_MIN,
      (count / max) * ACTIVITY_PLOT_HEIGHT
    )
    return [
      {
        bucket,
        x: bucket * ACTIVITY_SLOT_PITCH,
        y: ACTIVITY_PLOT_HEIGHT - height,
        height,
      },
    ]
  })
}

/** A tick under each bucket with a change: it marks that one happened, not how many (one
 * scale only, the reads'). */
export function activityTicks(
  changes: readonly number[]
): { bucket: number; x: number }[] {
  return changes.flatMap((count, bucket) =>
    count === 0 ? [] : [{ bucket, x: bucket * ACTIVITY_SLOT_PITCH }]
  )
}

/** What the drawing shows beyond the totals printed beside it, for a screen reader. */
export function activityLabel(
  reads: readonly number[],
  changes: readonly number[],
  spanLabel: string,
  stepSeconds: number
): string {
  const hours = stepSeconds / SECONDS_PER_HOUR
  const readBuckets = reads.filter((count) => count > 0).length
  const changeBuckets = changes.filter((count) => count > 0).length
  const most = Math.max(0, ...reads)
  return (
    `${spanLabel} ${hours}시간 단위 ${reads.length}구간 중 읽힌 구간 ${readBuckets}개` +
    `(최대 ${most}건), 변경된 구간 ${changeBuckets}개`
  )
}

/**
 * One row's 7일 활동 (#12): reads as bars per bucket over a baseline, changes as ticks
 * under it. Fixed at ACTIVITY_SLOTS slots, so 28 and 29 buckets share one width. Slots,
 * widths and ticks sit on whole units at 1×; a bar's height is in proportion and
 * crispEdges snaps it to the pixel grid. Hidden from assistive tech: the totals beside it
 * and activityLabel carry the numbers (#15).
 */
export function ActivitySpark({
  reads,
  changes,
  max,
  level,
}: {
  reads: readonly number[]
  changes: readonly number[]
  max: number
  level: ActivityLevel
}) {
  return (
    <svg
      aria-hidden="true"
      data-testid="activity-spark"
      data-level={level}
      data-max={max}
      data-buckets={reads.length}
      width={ACTIVITY_WIDTH}
      height={ACTIVITY_HEIGHT}
      viewBox={`0 0 ${ACTIVITY_WIDTH} ${ACTIVITY_HEIGHT}`}
      shapeRendering="crispEdges"
      className="shrink-0"
    >
      {/* The frame a row without reads still shows; the bars draw over it. */}
      <rect
        data-mark="baseline"
        className="fill-border"
        x={0}
        y={ACTIVITY_PLOT_HEIGHT - ACTIVITY_BASELINE_HEIGHT}
        width={ACTIVITY_WIDTH}
        height={ACTIVITY_BASELINE_HEIGHT}
      />
      {activityBars(reads, max).map((bar) => (
        <rect
          key={bar.bucket}
          data-mark="read"
          data-bucket={bar.bucket}
          className="fill-chart-1"
          x={bar.x}
          y={bar.y}
          width={ACTIVITY_BAR_WIDTH}
          height={bar.height}
        />
      ))}
      {/* A change is not an error: the ink colour, never the risk red. */}
      {activityTicks(changes).map((tick) => (
        <rect
          key={tick.bucket}
          data-mark="change"
          data-bucket={tick.bucket}
          className="fill-foreground"
          x={tick.x}
          y={ACTIVITY_PLOT_HEIGHT + ACTIVITY_TICK_GAP}
          width={ACTIVITY_BAR_WIDTH}
          height={ACTIVITY_TICK_HEIGHT}
        />
      ))}
    </svg>
  )
}

/**
 * The legend's key for one kind of mark (#12), drawn as the spark draws it: a stretch of
 * baseline with a full read bar over its middle slot, or a change tick under it.
 */
export function ActivityKey({ mark }: { mark: "read" | "change" }) {
  const width = ACTIVITY_KEY_SLOTS * ACTIVITY_SLOT_PITCH
  const x = Math.floor(ACTIVITY_KEY_SLOTS / 2) * ACTIVITY_SLOT_PITCH
  return (
    <svg
      aria-hidden="true"
      width={width}
      height={ACTIVITY_HEIGHT}
      viewBox={`0 0 ${width} ${ACTIVITY_HEIGHT}`}
      shapeRendering="crispEdges"
      className="shrink-0"
    >
      <rect
        className="fill-border"
        x={0}
        y={ACTIVITY_PLOT_HEIGHT - ACTIVITY_BASELINE_HEIGHT}
        width={width}
        height={ACTIVITY_BASELINE_HEIGHT}
      />
      {mark === "read" ? (
        <rect
          className="fill-chart-1"
          x={x}
          y={0}
          width={ACTIVITY_BAR_WIDTH}
          height={ACTIVITY_PLOT_HEIGHT}
        />
      ) : (
        <rect
          className="fill-foreground"
          x={x}
          y={ACTIVITY_PLOT_HEIGHT + ACTIVITY_TICK_GAP}
          width={ACTIVITY_BAR_WIDTH}
          height={ACTIVITY_TICK_HEIGHT}
        />
      )}
    </svg>
  )
}
