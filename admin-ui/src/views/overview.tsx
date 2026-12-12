import { useQuery, type UseQueryResult } from "@tanstack/react-query"
import { TriangleAlertIcon } from "lucide-react"

import { LatestReplicated } from "@/components/audit-histogram"
import { ErrorAlert } from "@/components/error-alert"
import { PageHeader, RefreshButton } from "@/components/page-header"
import { Sparkline } from "@/components/sparkline"
import { Status, type StatusKind } from "@/components/status"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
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
import { EMPTY_AUDIT_FILTERS } from "@/lib/api"
import type { AuditBuckets, MasterKeySource, Overview } from "@/lib/api-types"
import { presetOf, resolvePreset } from "@/lib/audit-range"
import {
  ACCESS_RETENTION_DAYS,
  DISPLAY_TIME_ZONE_TAG,
  LEDGER_SERIES_PRESET,
  OVERVIEW_WINDOW_HOURS,
} from "@/lib/constants"
import { formatTimestamp } from "@/lib/format"
import { LEDGER_ROWS, ledgerVerdict, type LedgerRow } from "@/lib/ledger"
import { useEnterAfterLoad } from "@/lib/motion"
import { queryKeys } from "@/lib/query"
import { routeHref, secretRefFromPath } from "@/lib/route"
import { useApi } from "@/session"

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

function InventoryFigures({ inventory }: { inventory: Overview["inventory"] }) {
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
    <dl
      data-testid="inventory-figures"
      className="flex flex-wrap gap-x-8 gap-y-3"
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
    </dl>
  )
}

// The ledger's sparklines: the whole audit projection over this preset, in its steps.
const SERIES_PRESET = presetOf(LEDGER_SERIES_PRESET)

type Series = UseQueryResult<AuditBuckets>

function SeriesCell({ row, series }: { row: LedgerRow; series: Series }) {
  const count = row.series
  if (count === undefined || !series.isSuccess) {
    return <span className="text-muted-foreground">—</span>
  }
  const values = series.data.buckets.map((bucket) => bucket[count])
  return (
    <span className="inline-flex items-center justify-end gap-2">
      <Sparkline
        values={values}
        spanLabel={SERIES_PRESET.label}
        stepSeconds={series.data.bucket_seconds}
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
          <TableHead className="text-right">
            최근 {OVERVIEW_WINDOW_HOURS}시간
          </TableHead>
          <TableHead className="text-right">{SERIES_PRESET.label}</TableHead>
          <TableHead className="text-right">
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
}: {
  writes: Overview["own_secret_writes"]
}) {
  return (
    <Card data-testid="own-secret-writes">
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
          로그인·연결 설정이 바뀝니다.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {writes.recent.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            기록된 변경이 없습니다.
          </p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>시각 {DISPLAY_TIME_ZONE_TAG}</TableHead>
                <TableHead>이벤트</TableHead>
                <TableHead>경로</TableHead>
                <TableHead>버전</TableHead>
                <TableHead>actor</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {writes.recent.map((row) => (
                <TableRow
                  key={`${row.occurred_at}-${row.secret_path}-${row.version}`}
                  data-own-secret="true"
                >
                  <TableCell>{formatTimestamp(row.occurred_at)}</TableCell>
                  <TableCell>{row.event_type}</TableCell>
                  <TableCell className="font-mono">
                    <a
                      className="underline-offset-4 hover:underline"
                      href={routeHref({
                        name: "secret",
                        secret: secretRefFromPath(row.secret_path),
                      })}
                    >
                      {row.secret_path}
                    </a>
                  </TableCell>
                  <TableCell className="font-mono">
                    {row.version ?? "—"}
                  </TableCell>
                  <TableCell>{row.actor ?? "—"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  )
}

function OverviewBody({ data, series }: { data: Overview; series: Series }) {
  return (
    <div className="flex flex-col gap-4">
      <p className="flex flex-wrap items-center gap-2 text-sm">
        <Status kind={KEY_SOURCE_STATUS[data.master_key_source]}>
          마스터 키
        </Status>
        <span className="font-mono" data-kpi="master-key-source">
          {data.master_key_source}
        </span>
        <span className="text-muted-foreground">
          {KEY_SOURCE_LABEL[data.master_key_source]}
        </span>
      </p>

      <Card size="sm">
        <CardHeader>
          <CardTitle>인벤토리</CardTitle>
          <CardDescription>
            Redis 인벤토리 기준 — 감사 로그 재구성이 아님
          </CardDescription>
        </CardHeader>
        <CardContent>
          <InventoryFigures inventory={data.inventory} />
        </CardContent>
      </Card>

      <Card size="sm">
        <CardHeader>
          <CardTitle>점검 원장</CardTitle>
          <CardDescription>
            판정은 최근 {OVERVIEW_WINDOW_HOURS}시간 수치로 내립니다.{" "}
            {SERIES_PRESET.label} 칸은 {SERIES_PRESET.label} 추이와 그 합계,
            전체는 PostgreSQL 감사 투영에 남은 모든 행입니다.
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
          {series.isError && <ErrorAlert error={series.error} />}
          {series.isSuccess && (
            <LatestReplicated at={series.data.latest_event_at} />
          )}
        </CardContent>
      </Card>

      <OwnSecretWrites writes={data.own_secret_writes} />

      <Card size="sm">
        <CardHeader>
          <CardTitle>출처별 읽기 접근 (전체)</CardTitle>
        </CardHeader>
        <CardContent>
          <ReadsByProvenance rows={data.read_access_by_provenance} />
        </CardContent>
      </Card>
    </div>
  )
}

export function OverviewView() {
  const api = useApi()
  // Read once per session, then on 새로고침 or after a change made here (lib/query.ts).
  const overview = useQuery({
    queryKey: queryKeys.overview,
    queryFn: () => api.overview(),
    staleTime: Infinity,
    gcTime: Infinity,
  })
  // The ledger's sparklines: PostgreSQL only, read with the overview and on its 새로고침.
  // The window is resolved when the read is made, never while rendering.
  const series = useQuery({
    queryKey: queryKeys.overviewSeries,
    queryFn: () =>
      api.auditBuckets(
        {
          ...EMPTY_AUDIT_FILTERS,
          ...resolvePreset(LEDGER_SERIES_PRESET, Date.now()),
        },
        SERIES_PRESET.stepSeconds
      ),
    staleTime: Infinity,
    gcTime: Infinity,
  })
  const enter = useEnterAfterLoad(overview.isPending)
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="개요"
        description="다른 운영자나 CLI 의 변경은 새로고침해야 보입니다."
      >
        <RefreshButton
          onRefresh={() => {
            void overview.refetch()
            void series.refetch()
          }}
          fetching={overview.isFetching || series.isFetching}
          readAt={overview.dataUpdatedAt}
        />
      </PageHeader>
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
        // The body's container fades in, never a graph in it (plan V5).
        <div {...enter}>
          <OverviewBody data={overview.data} series={series} />
        </div>
      )}
    </div>
  )
}
