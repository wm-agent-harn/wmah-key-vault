import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import {
  ArrowDownIcon,
  ArrowUpDownIcon,
  ArrowUpIcon,
  KeyRoundIcon,
} from "lucide-react"

import { ErrorAlert } from "@/components/error-alert"
import { PageHeader, RefreshButton } from "@/components/page-header"
import { ActiveBadge, OwnSecretBadge } from "@/components/secret-badges"
import { Status } from "@/components/status"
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
import type { SecretView } from "@/lib/api-types"
import {
  DISPLAY_TIME_ZONE_LABEL,
  ROTATION_AGE_WARN_DAYS,
} from "@/lib/constants"
import { formatTimestamp, rotationAgeDays, rotationAgeWarn } from "@/lib/format"
import { queryKeys } from "@/lib/query"
import { routeHref, secretRefFromPath } from "@/lib/route"
import { cn } from "@/lib/utils"
import { useApi } from "@/session"

// 활성 후 경과일's sort: none → descending (oldest activation first) → ascending.
type AgeSort = "none" | "descending" | "ascending"
const NEXT_SORT: Record<AgeSort, AgeSort> = {
  none: "descending",
  descending: "ascending",
  ascending: "none",
}
const SORT_ICON = {
  none: ArrowUpDownIcon,
  descending: ArrowDownIcon,
  ascending: ArrowUpIcon,
}

/** Sorted on the activation instant itself; paths with no active version always last. */
function sortByAge(secrets: SecretView[], sort: AgeSort): SecretView[] {
  if (sort === "none") return secrets
  const older = sort === "descending" ? 1 : -1
  return [...secrets].sort((a, b) => {
    if (a.activated_at === null || b.activated_at === null) {
      return Number(a.activated_at === null) - Number(b.activated_at === null)
    }
    return older * (Date.parse(a.activated_at) - Date.parse(b.activated_at))
  })
}

// A long path may break only after a "/", so the table fits a desktop window without
// splitting a segment; the text (and the link's name) stays the exact path.
function PathText({ path }: { path: string }) {
  return path.split("/").map((segment, index) => (
    <React.Fragment key={index}>
      {index > 0 && (
        <>
          /<wbr />
        </>
      )}
      {segment}
    </React.Fragment>
  ))
}

function RotationAge({ days }: { days: number | null }) {
  if (days === null) return <span className="text-muted-foreground">—</span>
  const warn = rotationAgeWarn(days)
  return (
    <div className="flex items-center gap-2">
      {/* Full at the warning threshold, and in the warning colour past it; the number
          and the status beside it say the same in words. */}
      <span aria-hidden="true" className="h-2 w-16 shrink-0 bg-muted">
        <span
          className={cn("block h-full", warn ? "bg-warning" : "bg-chart-1")}
          data-testid="rotation-age-bar"
          style={{
            width: `${Math.min(1, days / ROTATION_AGE_WARN_DAYS) * 100}%`,
          }}
        />
      </span>
      <span className="tabular-nums">{days}일</span>
      {warn && <Status kind="warning">{ROTATION_AGE_WARN_DAYS}일 넘음</Status>}
    </div>
  )
}

export function InventoryView() {
  const api = useApi()
  // Read once per session, then on 새로고침 or after a change made here (lib/query.ts).
  const inventory = useQuery({
    queryKey: queryKeys.inventory,
    queryFn: () => api.inventory(),
    staleTime: Infinity,
    gcTime: Infinity,
  })
  const [ageSort, setAgeSort] = React.useState<AgeSort>("none")
  const SortIcon = SORT_ICON[ageSort]

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="인벤토리"
        description="다른 운영자나 CLI 의 변경은 새로고침해야 보입니다."
      >
        <RefreshButton
          onRefresh={() => inventory.refetch()}
          fetching={inventory.isFetching}
          readAt={inventory.dataUpdatedAt}
        />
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
              <TableHead>활성화 시각 ({DISPLAY_TIME_ZONE_LABEL})</TableHead>
              <TableHead aria-sort={ageSort}>
                <Button
                  variant="ghost"
                  size="sm"
                  className="-ml-2.5"
                  onClick={() => setAgeSort(NEXT_SORT[ageSort])}
                >
                  활성 후 경과일
                  <SortIcon data-icon="inline-end" aria-hidden="true" />
                </Button>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sortByAge(inventory.data.secrets, ageSort).map((secret) => (
              <TableRow
                key={secret.path}
                data-path={secret.path}
                data-own-secret={secret.own_secret}
                data-activated-at={secret.activated_at ?? ""}
              >
                <TableCell className="font-mono whitespace-normal">
                  <a
                    className="underline-offset-4 hover:underline"
                    href={routeHref({
                      name: "secret",
                      secret: secretRefFromPath(secret.path),
                    })}
                  >
                    <PathText path={secret.path} />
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
                <TableCell>
                  {/* Who activated sits under when, as in the versions table: one column
                      fewer keeps the age column on a desktop screen. */}
                  {formatTimestamp(secret.activated_at)}
                  {secret.activated_by !== null && (
                    <div className="text-xs text-muted-foreground">
                      <span className="sr-only">활성화한 사람 </span>
                      {secret.activated_by}
                    </div>
                  )}
                </TableCell>
                <TableCell>
                  {/* Measured at the read the table shows, not at render. */}
                  <RotationAge
                    days={rotationAgeDays(
                      secret.activated_at,
                      inventory.dataUpdatedAt
                    )}
                  />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  )
}
