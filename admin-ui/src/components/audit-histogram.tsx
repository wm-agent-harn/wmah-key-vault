import * as React from "react"
import { keepPreviousData, useQuery } from "@tanstack/react-query"
import { ChartColumnIcon, TableIcon } from "lucide-react"

import { ErrorAlert } from "@/components/error-alert"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import type { AuditFilters } from "@/lib/api"
import type { AuditBucket, AuditBuckets } from "@/lib/api-types"
import { bucketBounds, retentionBoundary, type Bounds } from "@/lib/audit-range"
import {
  ACCESS_RETENTION_DAYS,
  DISPLAY_TIME_ZONE_TAG,
  STALE_ATTR,
  STALE_STATUS_TEXT,
} from "@/lib/constants"
import { formatTimestamp } from "@/lib/format"
import { useEnterAfterLoad } from "@/lib/motion"
import { queryKeys } from "@/lib/query"
import { useApi, useSession } from "@/session"

// A failure (permission_denied or decrypt_failure, the overview's 거부·실패 signals) is the
// one red on the chart, and never red alone: it is hatched and named in the legend.
const FAILURE_FILL = "bg-destructive"
const FAILURE_HATCH: React.CSSProperties = {
  backgroundImage:
    "repeating-linear-gradient(135deg, transparent 0 3px, var(--card) 3px 5px)",
}
const SUCCESS_FILL = "bg-chart-1"
// A non-zero count is never drawn thinner than this.
const SEGMENT_MIN_HEIGHT_PX = 2
const STALE = { [STALE_ATTR]: "" }

// The counts with the time they were read: a placeholder's dataUpdatedAt is 0, and the
// retention line of counts on show is measured from their own read (plan F8).
type ReadBuckets = AuditBuckets & { readAt: number }

const SECONDS_PER = { 일: 86400, 시간: 3600, 분: 60 } as const

/** A bucket width in words: `5분`, `1시간`, `4일`. */
export function stepLabel(seconds: number): string {
  for (const [unit, size] of Object.entries(SECONDS_PER)) {
    if (seconds % size === 0) return `${seconds / size}${unit}`
  }
  return `${seconds}초`
}

type Bar = {
  bucket: AuditBucket
  bounds: Bounds
  failed: number
  succeeded: number
}

function barsOf(data: AuditBuckets): Bar[] {
  return data.buckets.map((bucket) => {
    const failed = bucket.denied + bucket.decrypt_failures
    return {
      bucket,
      bounds: bucketBounds(bucket.start, data.bucket_seconds, data.until),
      failed,
      succeeded: bucket.events - failed,
    }
  })
}

function barName(bar: Bar): string {
  return (
    `${formatTimestamp(bar.bounds.since)}–${formatTimestamp(bar.bounds.until)} ` +
    `${DISPLAY_TIME_ZONE_TAG} 성공 ${bar.succeeded}건, 실패 ${bar.failed}건, ` +
    "이 구간으로 좁히기"
  )
}

/** The newest event the sink has replicated: a stalled sink looks like a quiet period. */
export function LatestReplicated({ at }: { at: string | null }) {
  return (
    <p
      data-testid="latest-replicated"
      className="text-sm text-muted-foreground tabular-nums"
    >
      {at === null ? (
        "복제된 이벤트 없음"
      ) : (
        <>
          가장 최근 복제된 이벤트{" "}
          <time dateTime={at}>{formatTimestamp(at)}</time>{" "}
          {DISPLAY_TIME_ZONE_TAG}
        </>
      )}
    </p>
  )
}

function Legend() {
  return (
    <ul
      aria-label="범례"
      className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground"
    >
      <li className="flex items-center gap-1.5">
        <span aria-hidden="true" className={`size-3 ${SUCCESS_FILL}`} />
        성공 — 실패가 아닌 모든 이벤트
      </li>
      <li className="flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className={`size-3 ${FAILURE_FILL}`}
          style={FAILURE_HATCH}
        />
        실패 — permission_denied · decrypt_failure (빗금)
      </li>
    </ul>
  )
}

function Bars({
  data,
  bars,
  boundaryMs,
  disabled,
  onNarrow,
}: {
  data: AuditBuckets
  bars: Bar[]
  boundaryMs: number | null
  // Counted for other conditions (#33): a bar keeps its focus and its arrows, but narrows
  // nothing.
  disabled: boolean
  onNarrow: (bounds: Bounds) => void
}) {
  // One tab stop for the whole chart (roving tabindex): the arrows move between bars.
  const [focused, setFocused] = React.useState(0)
  const buttons = React.useRef<(HTMLButtonElement | null)[]>([])
  const current = Math.min(focused, bars.length - 1)
  const most = Math.max(1, ...bars.map((bar) => bar.bucket.events))
  const sinceMs = Date.parse(data.since)
  const spanMs = Date.parse(data.until) - sinceMs

  function move(event: React.KeyboardEvent<HTMLDivElement>) {
    const targets: Record<string, number> = {
      ArrowRight: current + 1,
      ArrowLeft: current - 1,
      Home: 0,
      End: bars.length - 1,
    }
    if (!(event.key in targets)) return
    event.preventDefault()
    const next = Math.max(0, Math.min(bars.length - 1, targets[event.key]))
    setFocused(next)
    buttons.current[next]?.focus()
  }

  function height(count: number): React.CSSProperties {
    return {
      height: `${(count / most) * 100}%`,
      minHeight: count > 0 ? SEGMENT_MIN_HEIGHT_PX : 0,
    }
  }

  return (
    <div className="relative">
      <div
        role="group"
        aria-label="구간별 막대 — ← → 로 이동, Enter 로 그 구간 보기"
        onKeyDown={move}
        className="flex h-32 items-end gap-px border-b border-border"
      >
        {bars.map((bar, index) => (
          <button
            key={bar.bucket.start}
            ref={(element) => {
              buttons.current[index] = element
            }}
            type="button"
            tabIndex={index === current ? 0 : -1}
            data-bucket-start={bar.bounds.since}
            data-bucket-end={bar.bounds.until}
            aria-label={barName(bar)}
            aria-disabled={disabled || undefined}
            onClick={() => {
              if (!disabled) onNarrow(bar.bounds)
            }}
            onFocus={() => setFocused(index)}
            className="flex h-full min-w-0 flex-1 flex-col justify-end hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid aria-disabled:hover:bg-transparent"
          >
            {bar.failed > 0 && (
              <span
                data-segment="failure"
                className={`block w-full ${FAILURE_FILL}`}
                style={{ ...height(bar.failed), ...FAILURE_HATCH }}
              />
            )}
            {bar.succeeded > 0 && (
              <span
                data-segment="success"
                className={`block w-full ${SUCCESS_FILL}`}
                style={height(bar.succeeded)}
              />
            )}
          </button>
        ))}
      </div>
      {boundaryMs !== null && (
        <span
          aria-hidden="true"
          data-retention-line
          className="pointer-events-none absolute inset-y-0 border-l-2 border-dashed border-foreground"
          style={{
            left: `${Math.min(1, Math.max(0, (boundaryMs - sinceMs) / spanMs)) * 100}%`,
          }}
        />
      )}
    </div>
  )
}

function BucketTable({ bars }: { bars: Bar[] }) {
  return (
    <Table scrollLabel="구간별 건수 표" density="compact">
      <TableHeader>
        <TableRow>
          <TableHead>시작 {DISPLAY_TIME_ZONE_TAG}</TableHead>
          <TableHead>끝 {DISPLAY_TIME_ZONE_TAG}</TableHead>
          <TableHead className="text-right">합계</TableHead>
          <TableHead className="text-right">성공</TableHead>
          <TableHead className="text-right">실패</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {bars.map((bar) => (
          <TableRow key={bar.bucket.start} data-bucket-row={bar.bounds.since}>
            <TableCell>{formatTimestamp(bar.bounds.since)}</TableCell>
            <TableCell>{formatTimestamp(bar.bounds.until)}</TableCell>
            <TableCell className="text-right">{bar.bucket.events}</TableCell>
            <TableCell className="text-right">{bar.succeeded}</TableCell>
            <TableCell className="text-right">{bar.failed}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

function Chart({
  data,
  readAt,
  stale,
  onNarrow,
}: {
  data: AuditBuckets
  readAt: number
  // The last counts drawn while the new search's are read (#33): marked as the table's are,
  // and their total is not given, as it is not the new search's.
  stale: boolean
  onNarrow: (bounds: Bounds) => void
}) {
  const [tableOpen, setTableOpen] = React.useState(false)
  const tableId = React.useId()
  const bars = barsOf(data)
  const events = bars.reduce((sum, bar) => sum + bar.bucket.events, 0)
  const failed = bars.reduce((sum, bar) => sum + bar.failed, 0)
  // Measured at the read, not at render: rendering never reads the clock.
  const boundary = retentionBoundary(readAt)
  const boundaryMs = Date.parse(data.since) < boundary ? boundary : null
  return (
    <div
      aria-busy={stale || undefined}
      {...(stale ? STALE : {})}
      className="flex flex-col gap-3"
    >
      {stale ? (
        <p data-testid="histogram-stale" className="text-sm">
          {STALE_STATUS_TEXT}
        </p>
      ) : (
        <p data-testid="histogram-total" className="text-sm tabular-nums">
          합계 <span className="font-semibold">{events}</span>건 · 성공{" "}
          {events - failed}건 · 실패 {failed}건
        </p>
      )}
      <Bars
        data={data}
        bars={bars}
        boundaryMs={boundaryMs}
        disabled={stale}
        onNarrow={onNarrow}
      />
      <div className="flex justify-between gap-2 text-xs text-muted-foreground tabular-nums">
        <span>{formatTimestamp(data.since)}</span>
        <span>
          {formatTimestamp(data.until)} {DISPLAY_TIME_ZONE_TAG}
        </span>
      </div>
      <Legend />
      {boundaryMs !== null && (
        <p data-testid="retention-boundary" className="text-sm">
          점선 {formatTimestamp(new Date(boundaryMs).toISOString())}{" "}
          {DISPLAY_TIME_ZONE_TAG} — 이 앞은 평문 보기·lifecycle 행만 남음
          (access {ACCESS_RETENTION_DAYS}일 보존)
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
          <BucketTable bars={bars} />
        </div>
      )}
    </div>
  )
}

/**
 * V1: the table's own search counted per bucket — same conditions, same window — above
 * it. PostgreSQL only, read with the table and re-read on the same 새로고침 (the audit
 * screen refetches this query's key). A bar narrows the search to its `[start, end)`.
 */
export function AuditHistogram({
  filters,
  step,
  onNarrow,
}: {
  // The table's own filters, window included.
  filters: AuditFilters
  // null: not drawn, and nothing read (histogramBucketSeconds).
  step: number | null
  onNarrow: (bounds: Bounds) => void
}) {
  const api = useApi()
  const limits = useSession().audit_limits
  const query = useQuery({
    queryKey: queryKeys.auditBuckets(filters, step ?? 0),
    queryFn: async (): Promise<ReadBuckets> => ({
      ...(await api.auditBuckets(filters, step ?? 0)),
      readAt: Date.now(),
    }),
    enabled: step !== null,
    // As the table's search does (views/audit.tsx): the last counts drawn stay, marked,
    // until the new ones land.
    placeholderData: keepPreviousData,
  })
  const enter = useEnterAfterLoad(query.isPending)
  return (
    <Card size="sm" data-testid="audit-histogram">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ChartColumnIcon aria-hidden="true" />
          시간대별 분포
        </CardTitle>
        <CardDescription>
          {step === null
            ? "표와 같은 기간·조건의 건수 분포"
            : // The width of the bars on show: a placeholder's are the last search's.
              `표와 같은 기간·조건 · 막대 하나 ${stepLabel(query.data?.bucket_seconds ?? step)} · 막대를 누르면 그 구간만 봅니다`}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {step === null ? (
          <p data-testid="histogram-hidden" className="text-sm">
            since 가 비어 있거나 기간이 {limits.bucket_min_seconds}초보다 짧아
            분포를 그리지 않습니다. 표는 그대로 검색합니다.
          </p>
        ) : (
          <>
            {query.isPending && <Skeleton className="h-40 w-full" />}
            {query.isError && <ErrorAlert error={query.error} />}
            {query.isSuccess && (
              <div {...enter}>
                <Chart
                  data={query.data}
                  readAt={query.data.readAt}
                  stale={query.isPlaceholderData}
                  onNarrow={onNarrow}
                />
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  )
}
