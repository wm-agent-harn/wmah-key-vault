import { useQuery } from "@tanstack/react-query"
import { FilePlusIcon, KeyRoundIcon } from "lucide-react"

import { ErrorAlert } from "@/components/error-alert"
import { PageHeader, RefreshButton } from "@/components/page-header"
import { ActiveBadge, OwnSecretBadge } from "@/components/secret-badges"
import { Button } from "@/components/ui/button"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { formatTimestamp } from "@/lib/format"
import { queryKeys } from "@/lib/query"
import { routeHref, secretRefFromPath } from "@/lib/route"
import { useApi } from "@/session"

export function InventoryView() {
  const api = useApi()
  // Read once per session, then on 새로고침 or after a change made here (lib/query.ts).
  const inventory = useQuery({
    queryKey: queryKeys.inventory,
    queryFn: () => api.inventory(),
    staleTime: Infinity,
    gcTime: Infinity,
  })

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="인벤토리"
        description="Redis 의 모든 경로와 버전. 세션에서 처음 열 때와 새로고침·쓰기·전환·끄기 뒤에만 읽고, 읽을 때마다 list 1건과 경로별 inspect 가 감사 스트림에 기록됩니다. 다른 운영자나 CLI 의 변경은 새로고침해야 보입니다."
      >
        <RefreshButton
          onRefresh={() => inventory.refetch()}
          fetching={inventory.isFetching}
        />
        <Button
          size="sm"
          render={<a href={routeHref({ name: "write", secret: null })} />}
          nativeButton={false}
        >
          <FilePlusIcon data-icon="inline-start" />새 시크릿
        </Button>
      </PageHeader>
      {inventory.isPending && <Skeleton className="h-48 w-full" />}
      {inventory.isError && <ErrorAlert error={inventory.error} />}
      {inventory.isSuccess && inventory.data.secrets.length === 0 && (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <KeyRoundIcon />
            </EmptyMedia>
            <EmptyTitle>시크릿이 없습니다</EmptyTitle>
            <EmptyDescription>
              prefix {inventory.data.key_prefix} 아래에 저장된 경로가 없습니다.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
      {inventory.isSuccess && inventory.data.secrets.length > 0 && (
        <Table scrollLabel="인벤토리 표">
          <TableCaption>
            경로{" "}
            <span data-testid="inventory-count">
              {inventory.data.secrets.length}
            </span>
            개 · ⌘K 로 경로 검색
          </TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead>경로</TableHead>
              <TableHead>상태</TableHead>
              <TableHead className="text-right">버전 수</TableHead>
              <TableHead>활성화 시각</TableHead>
              <TableHead>활성화한 사람</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {inventory.data.secrets.map((secret) => (
              <TableRow
                key={secret.path}
                data-path={secret.path}
                data-own-secret={secret.own_secret}
                className="data-[own-secret=true]:bg-destructive/5"
              >
                <TableCell className="font-mono">
                  <a
                    className="underline-offset-4 hover:underline"
                    href={routeHref({
                      name: "secret",
                      secret: secretRefFromPath(secret.path),
                    })}
                  >
                    {secret.path}
                  </a>
                </TableCell>
                <TableCell>
                  <div className="flex flex-wrap gap-1">
                    <ActiveBadge activeVersion={secret.active_version} />
                    {secret.own_secret && <OwnSecretBadge />}
                  </div>
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {secret.versions.length}
                </TableCell>
                <TableCell>{formatTimestamp(secret.activated_at)}</TableCell>
                <TableCell>{secret.activated_by ?? "—"}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  )
}
