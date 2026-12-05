import type * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { TriangleAlertIcon } from "lucide-react"

import { ErrorAlert } from "@/components/error-alert"
import { PageHeader, RefreshButton } from "@/components/page-header"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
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
import type { MasterKeySource, Overview } from "@/lib/api-types"
import { ADMIN_PROVENANCE, OVERVIEW_WINDOW_HOURS } from "@/lib/constants"
import { formatTimestamp, timeHeadLabel } from "@/lib/format"
import { queryKeys } from "@/lib/query"
import { routeHref, secretRefFromPath } from "@/lib/route"
import { useApi } from "@/session"

const KEY_SOURCE_LABEL: Record<MasterKeySource, string> = {
  file: "파일 (플랫폼 credential)",
  dev: "dev 키",
  disabled: "없음 — 조회 전용",
}

function Figure({
  kpi,
  value,
  label,
}: {
  kpi: string
  value: number
  label: string
}) {
  return (
    <div className="flex flex-col">
      <span className="text-2xl font-semibold tabular-nums" data-kpi={kpi}>
        {value}
      </span>
      <span className="text-xs text-muted-foreground">{label}</span>
    </div>
  )
}

function KpiCard({
  title,
  description,
  children,
  ...props
}: React.ComponentProps<typeof Card> & {
  title: string
  description?: string
}) {
  return (
    <Card size="sm" {...props}>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        {description && <CardDescription>{description}</CardDescription>}
      </CardHeader>
      <CardContent className="flex flex-wrap gap-6">{children}</CardContent>
    </Card>
  )
}

function OverviewBody({ data }: { data: Overview }) {
  const windowLabel = `${OVERVIEW_WINDOW_HOURS}h`
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
        <KpiCard
          title="시크릿"
          description="Redis 인벤토리 기준 — 감사 로그 재구성이 아님"
        >
          <Figure kpi="secrets" value={data.inventory.secrets} label="경로" />
          <Figure
            kpi="services"
            value={data.inventory.services}
            label="서비스"
          />
          <Figure kpi="versions" value={data.inventory.versions} label="버전" />
          <Figure
            kpi="without-active"
            value={data.inventory.without_active_version}
            label="활성 버전 없음"
          />
          <Figure
            kpi="own-secrets"
            value={data.inventory.own_secrets}
            label="자기 시크릿"
          />
        </KpiCard>
        <KpiCard
          title={`키 없는 접근 (${windowLabel})`}
          description="마스터 키 없이 일어난 접근"
        >
          <div
            className="group/kpi flex flex-col rounded-md data-[alert=true]:px-2 data-[alert=true]:ring-2 data-[alert=true]:ring-destructive"
            data-alert={data.audit.keyless_24h > 0}
          >
            <span
              className="text-2xl font-semibold tabular-nums group-data-[alert=true]/kpi:text-destructive"
              data-kpi="keyless"
            >
              {data.audit.keyless_24h}
            </span>
            <span className="text-xs text-muted-foreground">
              {ADMIN_PROVENANCE} 제외
            </span>
          </div>
          <Figure
            kpi="keyless-admin-ui"
            value={data.audit.keyless_admin_ui_24h}
            label={`${ADMIN_PROVENANCE} 조회 (별도)`}
          />
        </KpiCard>
        <KpiCard title={`읽기 접근 (${windowLabel})`}>
          <Figure
            kpi="read-access"
            value={data.audit.read_access_24h}
            label="read_access"
          />
          <Figure
            kpi="keyed"
            value={data.audit.keyed_24h}
            label="키 있는 접근"
          />
          <Figure
            kpi="unobserved"
            value={data.audit.unobserved_24h}
            label="키 여부 미기록"
          />
        </KpiCard>
        <KpiCard title="마스터 키">
          <div className="flex flex-col gap-1">
            <Badge
              variant={
                data.master_key_source === "disabled"
                  ? "destructive"
                  : "secondary"
              }
              data-kpi="master-key-source"
            >
              {data.master_key_source}
            </Badge>
            <span className="text-xs text-muted-foreground">
              {KEY_SOURCE_LABEL[data.master_key_source]}
            </span>
          </div>
        </KpiCard>
        <KpiCard title="거부·실패 (전체)">
          <Figure
            kpi="denied"
            value={data.audit.denied}
            label="permission_denied"
          />
          <Figure
            kpi="decrypt-failures"
            value={data.audit.decrypt_failures}
            label="decrypt_failure"
          />
        </KpiCard>
        <KpiCard title="감사 이벤트 (전체)">
          <Figure kpi="audit-total" value={data.audit.total} label="전체" />
          <Figure
            kpi="lifecycle"
            value={data.audit.lifecycle}
            label="lifecycle"
          />
          <Figure kpi="access" value={data.audit.access} label="access" />
        </KpiCard>
      </div>

      <Card data-testid="own-secret-writes" className="ring-destructive/40">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <TriangleAlertIcon
              aria-hidden="true"
              className="text-destructive"
            />
            자기 시크릿 쓰기{" "}
            <Badge variant="destructive" data-kpi="own-secret-writes">
              {data.own_secret_writes.total}
            </Badge>
          </CardTitle>
          <CardDescription>
            관리 앱 자신의 시크릿(*/wmah-vault-admin/*) 변경 — 앱이 재시작할 때
            로그인·연결 설정이 바뀝니다.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {data.own_secret_writes.recent.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              기록된 변경이 없습니다.
            </p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>
                    시각 (
                    {timeHeadLabel(
                      data.own_secret_writes.recent.map(
                        (row) => row.occurred_at
                      )
                    )}
                    )
                  </TableHead>
                  <TableHead>이벤트</TableHead>
                  <TableHead>경로</TableHead>
                  <TableHead>버전</TableHead>
                  <TableHead>actor</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.own_secret_writes.recent.map((row) => (
                  <TableRow
                    key={`${row.occurred_at}-${row.secret_path}-${row.version}`}
                    data-own-secret="true"
                    className="bg-destructive/5"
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

      <Card size="sm">
        <CardHeader>
          <CardTitle>출처별 읽기 접근 (전체)</CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>provenance</TableHead>
                <TableHead className="text-right">이벤트</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.read_access_by_provenance.map((row) => (
                <TableRow key={row.provenance ?? "(none)"}>
                  <TableCell className="font-mono">
                    {row.provenance ?? "(없음 — CLI)"}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {row.events}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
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
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="개요"
        description="세션에서 처음 열 때와 새로고침·쓰기·전환·끄기 뒤에만 읽습니다 — 읽기마다 감사 스트림에 기록됩니다. 다른 운영자나 CLI 의 변경은 새로고침해야 보입니다."
      >
        <RefreshButton
          onRefresh={() => overview.refetch()}
          fetching={overview.isFetching}
          readAt={overview.dataUpdatedAt}
        />
      </PageHeader>
      {overview.isPending && <Skeleton className="h-48 w-full" />}
      {overview.isError && <ErrorAlert error={overview.error} />}
      {overview.isSuccess && overview.data.master_key_source === "disabled" && (
        <Alert variant="destructive">
          <TriangleAlertIcon />
          <AlertTitle>마스터 키 opt-in 없음</AlertTitle>
          <AlertDescription>
            이 배포에서는 쓰기·활성 전환·끄기·평문 보기가 꺼져 있습니다. 조회는
            계속 됩니다.
          </AlertDescription>
        </Alert>
      )}
      {overview.isSuccess && <OverviewBody data={overview.data} />}
    </div>
  )
}
