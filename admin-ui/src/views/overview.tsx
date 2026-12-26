import * as React from "react"
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query"
import { TriangleAlertIcon } from "lucide-react"

import { ActivityChart } from "@/components/activity-chart"
import { LatestReplicated, stepLabel } from "@/components/audit-histogram"
import { ErrorAlert } from "@/components/error-alert"
import { EventList } from "@/components/event-list"
import { PageHeader, RefreshButton } from "@/components/page-header"
import {
  CustomPeriodForm,
  PeriodButtons,
  usePeriod,
} from "@/components/period-picker"
import { Sparkline } from "@/components/sparkline"
import { Status, type StatusKind } from "@/components/status"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import {
  Card,
  CardAction,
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
import { EMPTY_AUDIT_FILTERS } from "@/lib/api"
import type { AuditBuckets, MasterKeySource, Overview } from "@/lib/api-types"
import {
  describeWindow,
  histogramBucketSeconds,
  presetOf,
  rangeLabel,
  resolveWindow,
  type AuditRange,
  type AuditWindow,
} from "@/lib/audit-range"
import {
  ACCESS_RETENTION_DAYS,
  DISPLAY_TIME_ZONE_TAG,
  LEDGER_SERIES_PRESET,
  OVERVIEW_DEFAULT_PRESET,
  OVERVIEW_PRESETS,
  OVERVIEW_WINDOW_HOURS,
} from "@/lib/constants"
import { LEDGER_ROWS, ledgerVerdict, type LedgerRow } from "@/lib/ledger"
import { useEnterAfterLoad } from "@/lib/motion"
import { queryKeys } from "@/lib/query"
import { routeHref } from "@/lib/route"
import { useApi, useSession } from "@/session"

const KEY_SOURCE_LABEL: Record<MasterKeySource, string> = {
  file: "파일 (플랫폼 credential)",
  dev: "dev 키",
  disabled: "없음 — 조회 전용",
}

// Running without the opt-in is the deployment's choice, not an attack: a warning (A14).
const KEY_SOURCE_STATUS: Record<MasterKeySource, StatusKind> = {
  file: "ok",
  dev: "neutral",
  disabled: "warning",
}

// What Redis holds now, not a count rebuilt from the audit log, and the key it is read with.
function Figures({ data }: { data: Overview }) {
  const { inventory, master_key_source: keySource } = data
  const figures = [
    { kpi: "secrets", value: inventory.secrets, label: "경로" },
    { kpi: "services", value: inventory.services, label: "서비스" },
    { kpi: "versions", value: inventory.versions, label: "버전" },
    {
      kpi: "without-active",
      value: inventory.without_active_version,
      label: "활성 버전 없음",
    },
    { kpi: "own-secrets", value: inventory.own_secrets, label: "자기 시크릿" },
  ]
  return (
    <Card size="sm">
      <CardContent>
        <dl
          data-testid="overview-figures"
          className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3 xl:grid-cols-6"
        >
          {figures.map((figure) => (
            // The label is first for a screen reader, under the number on screen.
            <div key={figure.kpi} className="flex flex-col-reverse">
              <dt className="text-xs text-muted-foreground">{figure.label}</dt>
              <dd
                className="text-2xl font-semibold tabular-nums"
                data-kpi={figure.kpi}
              >
                {figure.value}
              </dd>
            </div>
          ))}
          <div className="flex flex-col-reverse">
            <dt className="text-xs text-muted-foreground">
              마스터 키 · {KEY_SOURCE_LABEL[keySource]}
            </dt>
            <dd className="flex min-h-8 items-center">
              <Status kind={KEY_SOURCE_STATUS[keySource]}>
                <span
                  className="font-mono text-base"
                  data-kpi="master-key-source"
                >
                  {keySource}
                </span>
              </Status>
            </dd>
          </div>
        </dl>
      </CardContent>
    </Card>
  )
}

// The ledger's sparklines: the whole audit projection over this preset, in its steps.
const SERIES_PRESET = presetOf(LEDGER_SERIES_PRESET)

// One read of a period: the window it was resolved to then, when that was, and the counts —
// null when the window is not drawn (histogramBucketSeconds), and nothing was asked.
type PeriodCounts = {
  window: AuditWindow
  readAt: number
  counts: AuditBuckets | null
}

/**
 * Every event counted per bucket of a period: PostgreSQL only. Read once per period, like
 * the rest of the overview, then on 새로고침. Two callers on one period are one read.
 */
function usePeriodCounts(range: AuditRange): UseQueryResult<PeriodCounts> {
  const api = useApi()
  const limits = useSession().audit_limits
  return useQuery({
    queryKey: queryKeys.overviewCounts(range),
    queryFn: async (): Promise<PeriodCounts> => {
      // The window is resolved when the read is made, never while rendering.
      const readAt = Date.now()
      const window = resolveWindow(range, readAt)
      const step = histogramBucketSeconds(window, limits)
      const { since, until } = window
      const counts =
        step === null
          ? null
          : await api.auditBuckets(
              { ...EMPTY_AUDIT_FILTERS, since, until },
              step
            )
      return { window, readAt, counts }
    },
    staleTime: Infinity,
    gcTime: Infinity,
    // As the audit histogram does: the last period's counts stay, marked, until the new
    // ones land.
    placeholderData: keepPreviousData,
  })
}

type Series = UseQueryResult<PeriodCounts>

function SeriesCell({ row, series }: { row: LedgerRow; series: Series }) {
  const count = row.series
  const counts = series.data?.counts ?? null
  if (count === undefined || counts === null) {
    return <span className="text-muted-foreground">—</span>
  }
  const values = counts.buckets.map((bucket) => bucket[count])
  return (
    <span className="inline-flex items-center justify-end gap-2">
      <Sparkline
        values={values}
        spanLabel={SERIES_PRESET.label}
        stepSeconds={counts.bucket_seconds}
      />
      <span data-testid={`series-${row.id}`} className="min-w-8">
        {values.reduce((sum, value) => sum + value, 0)}
      </span>
    </span>
  )
}

function Ledger({ data, series }: { data: Overview; series: Series }) {
  return (
    <Table scrollLabel="점검 원장 표">
      <TableHeader>
        <TableRow>
          <TableHead>항목</TableHead>
          {/* The two long heads may wrap, so a 720 px window still shows 판정 (#129). */}
          <TableHead className="text-right whitespace-normal">
            최근 {OVERVIEW_WINDOW_HOURS}시간
          </TableHead>
          <TableHead className="text-right">{SERIES_PRESET.label}</TableHead>
          <TableHead className="text-right whitespace-normal">
            전체{" "}
            <span className="font-normal text-muted-foreground">
              (access 행은 {ACCESS_RETENTION_DAYS}일 보존)
            </span>
          </TableHead>
          <TableHead>판정</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {LEDGER_ROWS.map((row) => {
          const verdict = ledgerVerdict(row.id, data)
          return (
            <TableRow
              key={row.id}
              data-ledger={row.id}
              data-verdict={verdict.kind}
            >
              <TableCell className="whitespace-normal">
                {row.label}
                {row.id === "audit-total" && (
                  <span className="ml-2 text-xs text-muted-foreground">
                    lifecycle{" "}
                    <span className="tabular-nums" data-kpi="lifecycle">
                      {data.audit.lifecycle}
                    </span>{" "}
                    · access{" "}
                    <span className="tabular-nums" data-kpi="access">
                      {data.audit.access}
                    </span>
                  </span>
                )}
              </TableCell>
              <TableCell className="text-right">
                {row.recent === null ? (
                  <span className="text-muted-foreground">—</span>
                ) : row.searchAction === undefined ? (
                  <span data-kpi={row.recent.kpi}>
                    {data.audit[row.recent.count]}
                  </span>
                ) : (
                  // The served window, unchanged: 감사 lists exactly the rows counted here.
                  <a
                    className="underline underline-offset-4"
                    href={routeHref({
                      name: "audit",
                      link: { ...data.audit_window, action: row.searchAction },
                    })}
                  >
                    <span data-kpi={row.recent.kpi}>
                      {data.audit[row.recent.count]}
                    </span>
                    <span className="sr-only">
                      건, {row.label} 최근 {OVERVIEW_WINDOW_HOURS}시간 —
                      감사에서 보기
                    </span>
                  </a>
                )}
              </TableCell>
              <TableCell className="text-right">
                <SeriesCell row={row} series={series} />
              </TableCell>
              <TableCell className="text-right">
                <span data-kpi={row.total.kpi}>
                  {data.audit[row.total.count]}
                </span>
              </TableCell>
              <TableCell>
                <Status kind={verdict.kind}>{verdict.label}</Status>
              </TableCell>
            </TableRow>
          )
        })}
      </TableBody>
    </Table>
  )
}

function ReadsByProvenance({
  rows,
}: {
  rows: Overview["read_access_by_provenance"]
}) {
  if (rows.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        기록된 읽기 접근이 없습니다.
      </p>
    )
  }
  const most = Math.max(...rows.map((row) => row.events))
  return (
    <ul data-testid="reads-by-provenance" className="flex flex-col gap-2">
      {rows.map((row) => (
        <li
          key={row.provenance ?? "(none)"}
          className="grid grid-cols-[minmax(0,10rem)_1fr_auto] items-center gap-3"
        >
          <span className="truncate font-mono">
            {row.provenance ?? "(없음 — CLI)"}
          </span>
          <span aria-hidden="true" className="h-3 bg-muted">
            <span
              className="block h-full bg-chart-1"
              style={{ width: `${most > 0 ? (row.events / most) * 100 : 0}%` }}
            />
          </span>
          <span className="text-right tabular-nums">{row.events}</span>
        </li>
      ))}
    </ul>
  )
}

function OwnSecretWrites({
  writes,
  readAt,
}: {
  writes: Overview["own_secret_writes"]
  readAt: number
}) {
  return (
    <Card size="sm" data-testid="own-secret-writes">
      <CardHeader>
        <CardTitle>
          <Status kind="warning">
            자기 시크릿 쓰기{" "}
            <span className="tabular-nums" data-kpi="own-secret-writes">
              {writes.total}
            </span>
            건
          </Status>
        </CardTitle>
        <CardDescription>
          관리 앱 자신의 시크릿(*/wmah-vault-admin/*) 변경 — 앱이 재시작할 때
          로그인·연결 설정이 바뀝니다. 시각 {DISPLAY_TIME_ZONE_TAG}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {writes.recent.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            기록된 변경이 없습니다.
          </p>
        ) : (
          <EventList
            readAt={readAt}
            linkPaths
            events={writes.recent.map((row) => ({
              ...row,
              key: `${row.occurred_at}-${row.secret_path}-${row.version}`,
              operation: null,
              path: row.secret_path,
              prefix: null,
            }))}
          />
        )}
      </CardContent>
    </Card>
  )
}

function RecentEvents({
  events,
  readAt,
}: {
  events: Overview["recent_events"]
  readAt: number
}) {
  return (
    <Card size="sm" data-testid="recent-events">
      <CardHeader>
        <CardTitle>최근 감사 이벤트</CardTitle>
        <CardDescription>
          관리 앱이 화면을 그리려고 한 목록·조회는 뺐습니다. 시각{" "}
          {DISPLAY_TIME_ZONE_TAG}
        </CardDescription>
        <CardAction>
          <a
            className="text-sm text-link underline underline-offset-4"
            href={routeHref({ name: "audit" })}
          >
            감사에서 보기
          </a>
        </CardAction>
      </CardHeader>
      <CardContent>
        {events.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            기록된 이벤트가 없습니다.
          </p>
        ) : (
          <EventList
            readAt={readAt}
            events={events.map((event) => ({
              ...event,
              key: event.stream_entry_id,
              path: event.secret_path,
              version: null,
            }))}
          />
        )}
      </CardContent>
    </Card>
  )
}

/** 읽기와 변경 for the period chosen in the header. */
function Activity({ activity, series }: { activity: Series; series: Series }) {
  const limits = useSession().audit_limits
  const { data } = activity
  // Where no chart is drawn (none was asked for, or its read failed) the freshness line
  // stays: the ledger's 7일 read carries the same latest replicated event (runbook: 신선도).
  const freshness =
    data?.counts == null && !activity.isPending
      ? (series.data?.counts ?? null)
      : null
  const enter = useEnterAfterLoad(activity.isPending)
  return (
    <Card size="sm" data-testid="activity">
      <CardHeader>
        <CardTitle>읽기와 변경</CardTitle>
        <CardDescription>
          {data === undefined
            ? "모든 경로의 읽기와 변경"
            : `${rangeLabel(data.window.range)} · ${describeWindow(data.window)}${
                data.counts === null
                  ? ""
                  : ` · 막대 하나 ${stepLabel(data.counts.bucket_seconds)}`
              }`}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {activity.isPending && <Skeleton className="h-56 w-full" />}
        {activity.isError && <ErrorAlert error={activity.error} />}
        {data !== undefined && (
          <div {...enter}>
            {data.counts === null ? (
              <p data-testid="activity-hidden" className="text-sm">
                since 가 비어 있거나 기간이 {limits.bucket_min_seconds}초보다
                짧아 그래프를 그리지 않습니다.
              </p>
            ) : (
              <ActivityChart
                data={data.counts}
                readAt={data.readAt}
                stale={activity.isPlaceholderData}
              />
            )}
          </div>
        )}
        {freshness !== null && (
          <LatestReplicated at={freshness.latest_event_at} />
        )}
      </CardContent>
    </Card>
  )
}

function OverviewBody({
  data,
  readAt,
  series,
  activity,
}: {
  data: Overview
  readAt: number
  series: Series
  activity: Series
}) {
  return (
    <div className="flex flex-col gap-4">
      <Figures data={data} />

      {/* 읽기와 변경 takes the body's width, and 최근 감사 이벤트 a row of its own under the
          ledger, so the ledger's 판정 comes right after the chart (#135). */}
      <Activity activity={activity} series={series} />

      <Card size="sm">
        <CardHeader>
          <CardTitle>점검 원장</CardTitle>
          <CardDescription>
            판정은 선택한 기간과 관계없이 최근 {OVERVIEW_WINDOW_HOURS}시간
            수치로 내립니다. {SERIES_PRESET.label} 칸은 {SERIES_PRESET.label}{" "}
            추이와 그 합계, 전체는 PostgreSQL 감사 투영에 남은 모든 행입니다.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <Ledger data={data} series={series} />
          <p
            data-testid="ledger-link-caption"
            className="text-sm text-muted-foreground"
          >
            최근 {OVERVIEW_WINDOW_HOURS}시간 링크는 같은 창(집계 시각 기준{" "}
            {OVERVIEW_WINDOW_HOURS}시간)으로 감사를 엽니다. sink 가 나중에
            복제한 행이 더해질 수 있습니다. 링크가 없는 행은 감사 검색에 같은
            조건이 없습니다.
          </p>
          {/* On one period the chart above is the same read, and says so already. */}
          {series.isError && series.error !== activity.error && (
            <ErrorAlert error={series.error} />
          )}
        </CardContent>
      </Card>

      <RecentEvents events={data.recent_events} readAt={readAt} />

      <div className="grid items-start gap-4 xl:grid-cols-2">
        <OwnSecretWrites writes={data.own_secret_writes} readAt={readAt} />
        <Card size="sm">
          <CardHeader>
            <CardTitle>출처별 읽기 접근 (전체)</CardTitle>
          </CardHeader>
          <CardContent>
            <ReadsByProvenance rows={data.read_access_by_provenance} />
          </CardContent>
        </Card>
      </div>
    </div>
  )
}

const LEDGER_RANGE: AuditRange = { kind: "preset", id: LEDGER_SERIES_PRESET }

export function OverviewView() {
  const api = useApi()
  const queryClient = useQueryClient()
  const [range, setRange] = React.useState<AuditRange>({
    kind: "preset",
    id: OVERVIEW_DEFAULT_PRESET,
  })
  const period = usePeriod(range, setRange)
  // Read once per session, then on 새로고침 or after a change made here (lib/query.ts).
  const overview = useQuery({
    queryKey: queryKeys.overview,
    queryFn: () => api.overview(),
    staleTime: Infinity,
    gcTime: Infinity,
  })
  // The ledger's sparklines, whatever the period, and the chart's: read with the overview
  // and on its 새로고침, adding nothing to the vault's audit stream.
  const series = usePeriodCounts(LEDGER_RANGE)
  const activity = usePeriodCounts(range)
  const enter = useEnterAfterLoad(overview.isPending)

  function refresh() {
    // A period read before and not on show would come back older than 마지막 읽음 says.
    queryClient.removeQueries({
      queryKey: queryKeys.overviewCounts(),
      type: "inactive",
    })
    void queryClient.refetchQueries({
      queryKey: queryKeys.overview,
      type: "active",
    })
  }

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="개요"
        description="다른 운영자나 CLI 의 변경은 새로고침해야 보입니다."
      >
        <PeriodButtons period={period} presets={OVERVIEW_PRESETS} />
        <RefreshButton
          onRefresh={refresh}
          fetching={
            overview.isFetching || series.isFetching || activity.isFetching
          }
          readAt={overview.dataUpdatedAt}
        />
      </PageHeader>
      {period.customOpen && (
        <Card size="sm">
          <CardContent>
            <CustomPeriodForm period={period} />
          </CardContent>
        </Card>
      )}
      {overview.isPending && <Skeleton className="h-48 w-full" />}
      {overview.isError && <ErrorAlert error={overview.error} />}
      {overview.isSuccess && overview.data.master_key_source === "disabled" && (
        <Alert variant="warning" data-testid="master-key-optin">
          <TriangleAlertIcon />
          <AlertTitle>마스터 키 opt-in 없음</AlertTitle>
          <AlertDescription>
            이 배포에서는 쓰기·활성 전환·끄기·평문 보기가 꺼져 있습니다. 조회는
            계속 됩니다.
          </AlertDescription>
        </Alert>
      )}
      {overview.isSuccess && (
        // The body's container fades in, never a graph in it.
        <div {...enter}>
          <OverviewBody
            data={overview.data}
            readAt={overview.dataUpdatedAt}
            series={series}
            activity={activity}
          />
        </div>
      )}
    </div>
  )
}
