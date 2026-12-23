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
import { axisMax, axisTicks, bucketLabels } from "@/lib/chart-axis"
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
// A read is never drawn thinner than this.
const BAR_MIN_HEIGHT_PX = 2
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
        { id: "reads", label: "읽기", total: reads, mark: `h-3 ${READ_FILL}` },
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
            className="text-xl font-semibold tabular-nums"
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
  const end = axisMax(Math.max(0, ...columns.map((column) => column.reads)))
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
        <div className="relative h-40 w-8 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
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
          <div className="pointer-events-none absolute inset-x-0 top-0 h-40">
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
                className={`flex min-w-0 flex-1 flex-col ${index === active ? "bg-muted" : ""}`}
              >
                <span className="flex h-40 items-end justify-center">
                  {column.reads > 0 && (
                    <span
                      data-segment="reads"
                      className={`w-3/5 max-w-6 ${READ_FILL}`}
                      style={{
                        height: percent(column.reads, end),
                        minHeight: BAR_MIN_HEIGHT_PX,
                      }}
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
          <div className="relative h-4 text-xs text-muted-foreground tabular-nums">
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
              className="pointer-events-none absolute bottom-full z-10 mb-1 flex flex-col rounded-lg border border-border bg-popover px-2.5 py-1.5 text-xs whitespace-nowrap text-popover-foreground tabular-nums shadow-md"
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
 * Reads are bars on one axis; a change is a mark under it, so the two never share a scale.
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
      <p className="text-sm text-muted-foreground">
        읽기는 값을 가져간 건수입니다. 점검 원장의 읽기 접근은 목록과 조회, 평문
        보기도 셉니다.
      </p>
      {pruned && (
        <p data-testid="activity-pruned" className="text-sm">
          {ACCESS_RETENTION_DAYS}일이 지난 읽기는 지워져 이 그래프에 없습니다.
          변경은 남아 있습니다.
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
