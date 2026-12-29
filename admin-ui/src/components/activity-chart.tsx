import * as React from "react"
import { TableIcon } from "lucide-react"

import { LatestReplicated } from "@/components/audit-histogram"
import { Button } from "@/components/ui/button"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import type { AuditBuckets } from "@/lib/api-types"
import { bucketBounds, retentionBoundary } from "@/lib/audit-range"
import {
  axisMax,
  axisTicks,
  bucketLabels,
  linePath,
  linePoints,
} from "@/lib/chart-axis"
import {
  ACCESS_RETENTION_DAYS,
  DISPLAY_TIME_ZONE_TAG,
  STALE_ATTR,
  STALE_STATUS_TEXT,
} from "@/lib/constants"
import { formatTimestamp } from "@/lib/format"

// As the inventory's 7일 활동 draws them: reads in the first series colour, a change in the
// ink, as it is no error.
const READ_FILL = "bg-chart-1"
const CHANGE_FILL = "bg-foreground"
// A point on the reads line: the last bucket's, and the one being read. Ringed in the card's
// colour so it stands off the line it sits on.
const READ_DOT = `pointer-events-none absolute left-1/2 z-10 size-2 -translate-x-1/2 translate-y-1/2 rounded-full ring-2 ring-card ${READ_FILL}`
const STALE = { [STALE_ATTR]: "" }

type Column = {
  start: string
  end: string
  reads: number
  changes: number
}

function columnsOf(data: AuditBuckets): Column[] {
  return data.buckets.map((bucket) => {
    const bounds = bucketBounds(bucket.start, data.bucket_seconds, data.until)
    return {
      start: bounds.since,
      end: bounds.until,
      reads: bucket.reads,
      changes: bucket.changes,
    }
  })
}

const sum = (values: readonly number[]) =>
  values.reduce((total, value) => total + value, 0)

const percent = (part: number, whole: number) => `${(part / whole) * 100}%`

/** The two totals, each beside the mark that draws it: the chart's legend. */
function Totals({ reads, changes }: { reads: number; changes: number }) {
  return (
    <dl className="flex gap-6">
      {[
        {
          id: "reads",
          label: "읽기",
          total: reads,
          mark: `h-0.5 ${READ_FILL}`,
        },
        {
          id: "changes",
          label: "변경",
          total: changes,
          mark: `h-1.5 ${CHANGE_FILL}`,
        },
      ].map((item) => (
        <div key={item.id} className="flex flex-col">
          <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span
              aria-hidden="true"
              data-segment={item.id}
              className={`w-3 ${item.mark}`}
            />
            {item.label}
          </dt>
          <dd
            data-testid={`activity-total-${item.id}`}
            className="text-xl font-semibold"
          >
            {item.total}
          </dd>
        </div>
      ))}
    </dl>
  )
}

function Plot({
  columns,
  stepSeconds,
}: {
  columns: Column[]
  stepSeconds: number
}) {
  // The bucket being read: the pointer's, or the arrows' while the plot has the focus.
  const [active, setActive] = React.useState<number | null>(null)
  const [fromKeyboard, setFromKeyboard] = React.useState(false)
  const count = columns.length
  const reads = columns.map((column) => column.reads)
  const end = axisMax(Math.max(0, ...reads))
  const points = linePoints(reads, end)
  const at = active === null ? null : (columns[active] ?? null)
  const span =
    at === null
      ? ""
      : `${formatTimestamp(at.start)} ~ ${formatTimestamp(at.end)} ${DISPLAY_TIME_ZONE_TAG}`

  function move(event: React.KeyboardEvent<HTMLDivElement>) {
    const targets: Record<string, number> = {
      ArrowRight: active === null ? 0 : active + 1,
      ArrowLeft: active === null ? count - 1 : active - 1,
      Home: 0,
      End: count - 1,
    }
    if (event.key === "Escape") setActive(null)
    if (!(event.key in targets)) return
    event.preventDefault()
    setFromKeyboard(true)
    setActive(Math.max(0, Math.min(count - 1, targets[event.key])))
  }

  function point(index: number | null) {
    setFromKeyboard(false)
    setActive(index)
  }

  return (
    <div
      role="group"
      tabIndex={0}
      aria-label="구간별 읽기와 변경 — ← → 로 구간을 옮기며 값을 읽습니다"
      data-testid="activity-plot"
      onKeyDown={move}
      onBlur={() => point(null)}
      onPointerLeave={() => point(null)}
      // Its ring a padding away from the marks, the axis' end labels inside it: the top one
      // stands half above the plot's first line.
      className="relative -m-2 flex flex-col gap-1 rounded-lg p-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div aria-hidden="true" className="flex gap-2">
        <div className="relative h-40 w-8 shrink-0 text-right text-xs text-muted-foreground">
          {axisTicks(end).map((tick) => (
            <span
              key={tick}
              data-tick={tick}
              className="absolute right-0 translate-y-1/2 leading-none"
              style={{ bottom: percent(tick, end) }}
            >
              {tick}
            </span>
          ))}
        </div>
        <div className="relative min-w-0 flex-1">
          <div
            data-plot-grid=""
            className="pointer-events-none absolute inset-x-0 top-0 h-40"
          >
            {axisTicks(end).map((tick) => (
              <span
                key={tick}
                className={`absolute inset-x-0 border-b ${tick === 0 ? "border-input" : "border-border"}`}
                style={{ bottom: percent(tick, end) }}
              />
            ))}
          </div>
          <div className="relative flex">
            {columns.map((column, index) => (
              <span
                key={column.start}
                data-column={column.start}
                onPointerEnter={() => point(index)}
                className="flex min-w-0 flex-1 flex-col"
              >
                {/* The marks of a bucket are drawn inside its own column, at its middle. */}
                <span className="relative h-40">
                  {index === active && (
                    <>
                      <span
                        data-crosshair=""
                        className="pointer-events-none absolute inset-y-0 left-1/2 border-l border-muted-foreground"
                      />
                      <span
                        data-segment="reads-marker"
                        className={READ_DOT}
                        style={{ bottom: percent(column.reads, end) }}
                      />
                    </>
                  )}
                  {index === count - 1 && (
                    <span
                      data-segment="reads-end"
                      className={READ_DOT}
                      style={{ bottom: percent(column.reads, end) }}
                    />
                  )}
                </span>
                {/* A mark under the line says a change happened; how many is read with it. */}
                <span className="flex h-4 items-center justify-center">
                  {column.changes > 0 && (
                    <span
                      data-segment="changes"
                      className={`h-1.5 w-3/5 max-w-6 ${CHANGE_FILL}`}
                    />
                  )}
                </span>
              </span>
            ))}
          </div>
          {/* Over the columns, a bucket one unit wide and the axis' end high, stretched to the
              plot as the inventory's sparkline is: its stroke keeps its width. Sized on both
              sides, as an svg is never stretched by its insets; drawn past its edges, so a
              line at 0 or at the end is not cut to half its width. The pointer passes through
              to the columns under it. Painted in the chart's colour, not `currentColor`: while
              the last period shows, its text is muted but its marks only fade, the dots too. */}
          <svg
            aria-hidden="true"
            data-plot="reads"
            viewBox={`0 0 ${count} ${end}`}
            preserveAspectRatio="none"
            className="pointer-events-none absolute inset-x-0 top-0 h-40 w-full overflow-visible"
          >
            <path
              data-area="reads"
              d={`${linePath([...points, [count - 0.5, end], [0.5, end]])}Z`}
              className="fill-chart-1"
              fillOpacity={0.1}
            />
            <path
              data-line="reads"
              d={linePath(points)}
              fill="none"
              className="stroke-chart-1"
              strokeWidth={2}
              vectorEffect="non-scaling-stroke"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          </svg>
          <div className="relative h-4 text-xs text-muted-foreground">
            {bucketLabels(
              columns.map((column) => column.start),
              stepSeconds
            ).map((label) => (
              <span
                key={label.index}
                data-label={label.index}
                className="absolute whitespace-nowrap"
                style={{ left: percent(label.index, count) }}
              >
                {label.text}
              </span>
            ))}
          </div>
          {at !== null && active !== null && (
            // Kept inside the plot by its own width: at its left edge for the first bucket,
            // at its right for the last.
            <span
              data-testid="activity-tooltip"
              className="pointer-events-none absolute bottom-full z-10 mb-1 flex flex-col rounded-lg border border-border bg-popover px-2.5 py-1.5 text-xs whitespace-nowrap text-popover-foreground shadow-md"
              style={{
                left: percent(active + 0.5, count),
                transform: `translateX(-${percent(active + 0.5, count)})`,
              }}
            >
              <span className="font-semibold">
                읽기 {at.reads} · 변경 {at.changes}
              </span>
              <span className="text-muted-foreground">{span}</span>
            </span>
          )}
        </div>
      </div>
      {/* Said only for the arrows: a pointer passing over would talk over everything. */}
      <span role="status" className="sr-only">
        {at !== null && fromKeyboard
          ? `${span}, 읽기 ${at.reads}건, 변경 ${at.changes}건`
          : ""}
      </span>
    </div>
  )
}

function ColumnTable({ columns }: { columns: Column[] }) {
  return (
    <Table scrollLabel="구간별 읽기와 변경 표" density="compact">
      <TableHeader>
        <TableRow>
          <TableHead>시작 {DISPLAY_TIME_ZONE_TAG}</TableHead>
          <TableHead>끝 {DISPLAY_TIME_ZONE_TAG}</TableHead>
          <TableHead className="text-right">읽기</TableHead>
          <TableHead className="text-right">변경</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {columns.map((column) => (
          <TableRow key={column.start} data-activity-row={column.start}>
            <TableCell>{formatTimestamp(column.start)}</TableCell>
            <TableCell>{formatTimestamp(column.end)}</TableCell>
            <TableCell className="text-right">{column.reads}</TableCell>
            <TableCell className="text-right">{column.changes}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

/**
 * Every path's value reads and changes per bucket of one window: the overview's 읽기와 변경.
 * Reads are a line over a light area on one axis; a change is a mark under it, so the two
 * never share a scale.
 * The numbers are read with the pointer, the arrows or 표로 보기.
 */
export function ActivityChart({
  data,
  readAt,
  stale,
}: {
  data: AuditBuckets
  readAt: number
  // The last period's counts, kept while the next one's are read: marked, and without
  // their totals, which are not the next period's.
  stale: boolean
}) {
  const [tableOpen, setTableOpen] = React.useState(false)
  const tableId = React.useId()
  const columns = React.useMemo(() => columnsOf(data), [data])
  // Measured at the read, not at render: rendering never reads the clock.
  const pruned = Date.parse(data.since) < retentionBoundary(readAt)
  return (
    <div
      data-testid="activity-chart"
      data-since={data.since}
      data-until={data.until}
      aria-busy={stale || undefined}
      {...(stale ? STALE : {})}
      className="flex flex-col gap-3"
    >
      {stale ? (
        <p data-testid="activity-stale" className="text-sm">
          {STALE_STATUS_TEXT}
        </p>
      ) : (
        <Totals
          reads={sum(columns.map((column) => column.reads))}
          changes={sum(columns.map((column) => column.changes))}
        />
      )}
      <Plot
        key={`${data.since}-${data.until}`}
        columns={columns}
        stepSeconds={data.bucket_seconds}
      />
      {pruned && (
        <p data-testid="activity-pruned" className="text-sm">
          {ACCESS_RETENTION_DAYS}일 이전 읽기 없음 · 변경은 있음
        </p>
      )}
      <LatestReplicated at={data.latest_event_at} />
      <div>
        <Button
          variant="outline"
          size="sm"
          aria-expanded={tableOpen}
          aria-controls={tableId}
          onClick={() => setTableOpen(!tableOpen)}
        >
          <TableIcon data-icon="inline-start" />
          표로 보기
        </Button>
      </div>
      {tableOpen && (
        <div id={tableId}>
          <ColumnTable columns={columns} />
        </div>
      )}
    </div>
  )
}
