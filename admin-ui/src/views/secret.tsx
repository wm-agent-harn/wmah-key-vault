import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import {
  EyeIcon,
  FilePlusIcon,
  HistoryIcon,
  PowerOffIcon,
  Undo2Icon,
  ZapIcon,
} from "lucide-react"

import {
  ActivateDialog,
  type ActivateTarget,
} from "@/components/activate-dialog"
import { AuditTable } from "@/components/audit-table"
import {
  DeactivateDialog,
  type DeactivateTarget,
} from "@/components/deactivate-dialog"
import { ErrorAlert } from "@/components/error-alert"
import { PageHeader, RefreshButton } from "@/components/page-header"
import { RevealDialog, type RevealTarget } from "@/components/reveal-dialog"
import { ActiveBadge, OwnSecretBadge } from "@/components/secret-badges"
import { Status } from "@/components/status"
import { Button } from "@/components/ui/button"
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
import type { SecretView as SecretData } from "@/lib/api-types"
import { EMPTY_AUDIT_FILTERS } from "@/lib/api"
import { SECRET_RECENT_AUDIT_LIMIT } from "@/lib/constants"
import { formatTimestamp, isRollback, timeHeadLabel } from "@/lib/format"
import { queryKeys } from "@/lib/query"
import { routeHref, type SecretRef } from "@/lib/route"
import { useApi } from "@/session"

function pathOf(secret: SecretRef): string {
  return `${secret.env}/${secret.service}/${secret.secretName}`
}

function Versions({
  secret,
  data,
  onActivate,
  onReveal,
}: {
  secret: SecretRef
  data: SecretData
  onActivate: (target: ActivateTarget) => void
  onReveal: (target: RevealTarget) => void
}) {
  // Newest first; the API returns them oldest first.
  const versions = [...data.versions].reverse()
  const createdZone = timeHeadLabel(versions.map((item) => item.created_at))
  const activatedZone = timeHeadLabel(versions.map((item) => item.activated_at))
  return (
    <Table scrollLabel="버전 표">
      <TableHeader>
        <TableRow>
          <TableHead>버전</TableHead>
          <TableHead>상태</TableHead>
          <TableHead>key_id</TableHead>
          <TableHead>생성 ({createdZone})</TableHead>
          <TableHead>활성화 ({activatedZone})</TableHead>
          <TableHead>활성화한 사람</TableHead>
          <TableHead className="text-right">동작</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {versions.map((version) => {
          const rollback = isRollback(
            data.versions,
            data.active_version,
            version.version
          )
          return (
            <TableRow
              key={version.version}
              data-version={version.version}
              data-active={version.is_active}
            >
              <TableCell className="font-mono">{version.version}</TableCell>
              <TableCell>
                {version.is_active && <Status kind="active">활성</Status>}
              </TableCell>
              <TableCell className="font-mono">{version.key_id}</TableCell>
              <TableCell>{formatTimestamp(version.created_at)}</TableCell>
              <TableCell>{formatTimestamp(version.activated_at)}</TableCell>
              <TableCell>{version.activated_by ?? "—"}</TableCell>
              <TableCell>
                <div className="flex justify-end gap-2">
                  {!version.is_active && (
                    <Button
                      variant="outline"
                      size="sm"
                      aria-label={`${version.version} ${rollback ? "롤백" : "활성화"}`}
                      onClick={() =>
                        onActivate({
                          secret,
                          path: data.path,
                          current: data.active_version,
                          target: version.version,
                          rollback,
                          ownSecret: data.own_secret,
                        })
                      }
                    >
                      {rollback ? (
                        <Undo2Icon data-icon="inline-start" />
                      ) : (
                        <ZapIcon data-icon="inline-start" />
                      )}
                      {rollback ? "롤백" : "활성화"}
                    </Button>
                  )}
                  <Button
                    variant="secondary"
                    size="sm"
                    aria-label={`${version.version} 평문 보기`}
                    onClick={() =>
                      onReveal({
                        secret,
                        path: data.path,
                        version: version.version,
                      })
                    }
                  >
                    <EyeIcon data-icon="inline-start" />
                    평문 보기
                  </Button>
                </div>
              </TableCell>
            </TableRow>
          )
        })}
      </TableBody>
    </Table>
  )
}

function RecentAudit({ path }: { path: string }) {
  const api = useApi()
  // PostgreSQL only — an audit search adds nothing to the vault audit stream.
  const recent = useQuery({
    queryKey: queryKeys.secretAudit(path),
    queryFn: () =>
      api.audit(
        { ...EMPTY_AUDIT_FILTERS, path },
        { limit: SECRET_RECENT_AUDIT_LIMIT, cursor: null }
      ),
  })
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <HistoryIcon aria-hidden="true" />이 경로의 최근 감사
        </CardTitle>
        <CardDescription>
          PostgreSQL 감사 투영 · 최근 {SECRET_RECENT_AUDIT_LIMIT}건
        </CardDescription>
        <CardAction>
          <RefreshButton
            onRefresh={() => recent.refetch()}
            fetching={recent.isFetching}
            readAt={recent.dataUpdatedAt}
          />
        </CardAction>
      </CardHeader>
      <CardContent>
        {recent.isPending && <Skeleton className="h-24 w-full" />}
        {recent.isError && <ErrorAlert error={recent.error} />}
        {recent.isSuccess &&
          (recent.data.items.length === 0 ? (
            <p className="text-sm text-muted-foreground">기록이 없습니다.</p>
          ) : (
            <div data-testid="secret-recent-audit">
              <AuditTable items={recent.data.items} />
            </div>
          ))}
      </CardContent>
    </Card>
  )
}

export function SecretView({ secret }: { secret: SecretRef }) {
  const api = useApi()
  const path = pathOf(secret)
  // Read every time the page opens — unlike the lists, never kept for the session — so a
  // switch or rollback is decided on current versions (lib/query.ts).
  const detail = useQuery({
    queryKey: queryKeys.secret(path),
    queryFn: () => api.secret(secret.env, secret.service, secret.secretName),
  })
  const [activateTarget, setActivateTarget] =
    React.useState<ActivateTarget | null>(null)
  const [revealTarget, setRevealTarget] = React.useState<RevealTarget | null>(
    null
  )
  const [deactivateTarget, setDeactivateTarget] =
    React.useState<DeactivateTarget | null>(null)
  // Only an active path can be switched off, and never the app's own secrets: the
  // backend refuses those (own_secret_refused), so the button is not offered.
  const activeVersion = detail.isSuccess ? detail.data.active_version : null
  const canDeactivate =
    detail.isSuccess && activeVersion !== null && !detail.data.own_secret

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={<span className="font-mono">{path}</span>}
        description={
          detail.isSuccess ? (
            <span className="flex flex-wrap items-center gap-1">
              <ActiveBadge activeVersion={detail.data.active_version} />
              {detail.data.own_secret && <OwnSecretBadge />}
            </span>
          ) : undefined
        }
      >
        <RefreshButton
          onRefresh={() => detail.refetch()}
          fetching={detail.isFetching}
          readAt={detail.dataUpdatedAt}
        />
        {canDeactivate && (
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              setDeactivateTarget({ secret, path, current: activeVersion })
            }
          >
            <PowerOffIcon data-icon="inline-start" />
            끄기
          </Button>
        )}
        <Button
          size="sm"
          render={<a href={routeHref({ name: "write", secret })} />}
          nativeButton={false}
        >
          <FilePlusIcon data-icon="inline-start" />새 버전 쓰기
        </Button>
      </PageHeader>
      <Card>
        <CardHeader>
          <CardTitle>버전</CardTitle>
          <CardDescription>
            활성 전환·롤백·끄기는 확인 단계를 거치고, 평문 보기는 사유가
            필요합니다.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {detail.isPending && <Skeleton className="h-32 w-full" />}
          {detail.isError && <ErrorAlert error={detail.error} />}
          {detail.isSuccess && (
            <Versions
              secret={secret}
              data={detail.data}
              onActivate={setActivateTarget}
              onReveal={setRevealTarget}
            />
          )}
        </CardContent>
      </Card>
      <RecentAudit path={path} />
      <ActivateDialog
        target={activateTarget}
        onClose={() => setActivateTarget(null)}
      />
      <RevealDialog
        target={revealTarget}
        onClose={() => setRevealTarget(null)}
      />
      <DeactivateDialog
        target={deactivateTarget}
        onClose={() => setDeactivateTarget(null)}
      />
    </div>
  )
}
