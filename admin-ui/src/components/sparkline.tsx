import { cn } from "@/lib/utils"

const SECONDS_PER_HOUR = 3600
// The drawing's own coordinate box; the SVG scales it to the cell.
export const SPARKLINE_WIDTH = 96
export const SPARKLINE_HEIGHT = 24
// Half the stroke: the line at 0 or at the maximum is not clipped.
const INSET = 1

/** Each value's point: evenly spread left to right, 0 at the bottom, the maximum at the top. */
export function sparklinePoints(
  values: readonly number[]
): [x: number, y: number][] {
  const most = Math.max(0, ...values)
  const span = SPARKLINE_HEIGHT - 2 * INSET
  return values.map((value, index) => [
    values.length === 1
      ? SPARKLINE_WIDTH / 2
      : (index / (values.length - 1)) * SPARKLINE_WIDTH,
    SPARKLINE_HEIGHT - INSET - (most === 0 ? 0 : (value / most) * span),
  ])
}

/** The line as text: what a screen reader hears instead of the drawing. */
export function sparklineLabel(
  values: readonly number[],
  spanLabel: string,
  stepSeconds: number
): string {
  const total = values.reduce((sum, value) => sum + value, 0)
  const most = Math.max(0, ...values)
  const hours = stepSeconds / SECONDS_PER_HOUR
  return `${spanLabel} 추이 합계 ${total}건, 최대 ${most}건, ${hours}시간 단위`
}

export function Sparkline({
  values,
  spanLabel,
  stepSeconds,
  className,
}: {
  values: readonly number[]
  spanLabel: string
  stepSeconds: number
  className?: string
}) {
  const points = sparklinePoints(values)
    .map(([x, y]) => `${x},${y}`)
    .join(" ")
  return (
    <svg
      role="img"
      aria-label={sparklineLabel(values, spanLabel, stepSeconds)}
      viewBox={`0 0 ${SPARKLINE_WIDTH} ${SPARKLINE_HEIGHT}`}
      preserveAspectRatio="none"
      className={cn("h-6 w-24 shrink-0 text-chart-1", className)}
    >
      <polyline
        points={points}
        fill="none"
        stroke="currentColor"
        strokeWidth={2 * INSET}
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  )
}
