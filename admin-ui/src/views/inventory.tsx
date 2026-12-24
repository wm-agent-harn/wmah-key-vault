import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import {
  ArrowDownIcon,
  ArrowUpDownIcon,
  ArrowUpIcon,
  ChevronRightIcon,
  KeyRoundIcon,
} from "lucide-react"

import {
  ACTIVITY_HEIGHT,
  ACTIVITY_WIDTH,
  ActivityKey,
  activityLabel,
  ActivitySpark,
  type ActivityLevel,
} from "@/components/activity-spark"
import { LatestReplicated, stepLabel } from "@/components/audit-histogram"
import { ErrorAlert } from "@/components/error-alert"
import { useInventoryExpansion } from "@/components/inventory-expansion"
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
import { presetOf, resolvePreset } from "@/lib/audit-range"
import {
  DISPLAY_TIME_ZONE_TAG,
  INSTANT_ATTR,
  LEDGER_SERIES_PRESET,
  ROTATION_AGE_WARN_DAYS,
} from "@/lib/constants"
import { formatTimestamp, rotationAgeDays, rotationAgeWarn } from "@/lib/format"
import {
  groupInventory,
  inventoryActivity,
  pathRowId,
  type Activity,
  type AgeSort,
  type InventoryActivity,
  type InventoryGroup,
} from "@/lib/inventory-groups"
import { inventorySizer, type InventorySizer } from "@/lib/inventory-sizer"
import { useEnterAfterLoad } from "@/lib/motion"
import { queryKeys } from "@/lib/query"
import { routeHref, secretRefFromPath } from "@/lib/route"
import { cn } from "@/lib/utils"
import { useApi } from "@/session"

// The window of the 7일 활동 column: the overview ledger's preset, the same 7 days.
const SERIES_PRESET = presetOf(LEDGER_SERIES_PRESET)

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

// The cells of the columns whose path row cells differ from the default: a path row's and
// the column sizer's share them, so the sizer measures what a row draws.
const PATH_CELL = "pl-8 font-mono whitespace-normal"
const COUNT_CELL = "text-right tabular-nums"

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

/** What the 7일 활동 marks mean, once above the table rather than in every cell. */
function ActivityLegend() {
  return (
    <ul
      aria-label={`${SERIES_PRESET.label} 활동 범례`}
      className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground"
    >
      <li className="flex items-center gap-1.5">
        <ActivityKey mark="read" />
        읽기 ({stepLabel(SERIES_PRESET.stepSeconds)})
      </li>
      <li className="flex items-center gap-1.5">
        <ActivityKey mark="change" />
        변경
      </li>
    </ul>
  )
}

/** An empty box as wide and as tall as a spark. */
function SparkBox() {
  return (
    <span
      aria-hidden="true"
      className="shrink-0"
      style={{ width: ACTIVITY_WIDTH, height: ACTIVITY_HEIGHT }}
    />
  )
}

/**
 * A row's 7일 활동: the spark on its level's scale, the totals beside it, and on a
 * path never read in the window 「7일 읽힘 없음」 — only once the series is read, so the
 * toolbar shows the newest replicated event beside it. `—` when the read failed.
 * While it is made, a still placeholder as wide as the spark and its totals, so the
 * column keeps its width when they land. In the column sizer (`sizing`) an empty box
 * stands in for the spark, which is drawn at one size whatever it shows, so `max` is
 * not read there.
 */
function ActivityCell({
  activity,
  max,
  level,
  failed,
  sizing = false,
}: {
  activity: Activity | undefined
  max: number
  level: ActivityLevel
  failed: boolean
  sizing?: boolean
}) {
  if (failed) return <span className="text-muted-foreground">—</span>
  if (activity === undefined) {
    return (
      <span className="inline-flex items-center gap-2 text-muted-foreground">
        <SparkBox />
        <span aria-hidden="true" className="text-xs tabular-nums">
          읽기 … · 변경 …
        </span>
        <span className="sr-only">{SERIES_PRESET.label} 활동 읽는 중</span>
      </span>
    )
  }
  const sum = (counts: number[]) => counts.reduce((total, n) => total + n, 0)
  const reads = sum(activity.reads)
  return (
    <span className="inline-flex items-center gap-2">
      {sizing ? (
        <SparkBox />
      ) : (
        <ActivitySpark
          reads={activity.reads}
          changes={activity.changes}
          max={max}
          level={level}
        />
      )}
      <span data-testid="activity-totals" className="text-xs tabular-nums">
        읽기 {reads} · 변경 {sum(activity.changes)}
      </span>
      <span className="sr-only">
        {activityLabel(
          activity.reads,
          activity.changes,
          SERIES_PRESET.label,
          SERIES_PRESET.stepSeconds
        )}
      </span>
      {level === "path" && reads === 0 && (
        <Status kind="neutral">{SERIES_PRESET.label} 읽힘 없음</Status>
      )}
    </span>
  )
}

/** A path row cell's content, in the wrapper that closes to no height with its group
 * (index.css). */
function RowReveal({ children }: { children?: React.ReactNode }) {
  return (
    <div data-slot="row-reveal">
      <div>{children}</div>
    </div>
  )
}

/** A path's 상태: whether it has an active version, its ID left to the secret's page
 * (ActiveBadge), and beside it, for the app's own secrets, when a change applies. */
function PathStatus({
  activeVersion,
  ownSecret,
}: {
  activeVersion: string | null
  ownSecret: boolean
}) {
  return (
    <div className="flex flex-wrap gap-1">
      <ActiveBadge activeVersion={activeVersion} showVersion={false} />
      {ownSecret && <OwnSecretBadge />}
    </div>
  )
}

/** Who activated a path's active version, under when. */
function ActivatedBy({ name }: { name: string }) {
  return (
    <div className="text-xs text-muted-foreground">
      <span className="sr-only">활성화한 사람 </span>
      {name}
    </div>
  )
}

/**
 * A group's row: the key that opens and closes it, how many paths it holds and how many
 * of them have no active version or an old one. One line by design: nothing in it
 * wraps, so it is never taller than a path row.
 */
function GroupRow({
  group,
  open,
  drawn,
  readAt,
  activity,
  failed,
  onToggle,
}: {
  group: InventoryGroup
  open: boolean
  // Whether its path rows are in the DOM.
  drawn: boolean
  readAt: number
  activity: InventoryActivity | null
  failed: boolean
  onToggle: () => void
}) {
  const off = group.secrets.filter(
    (secret) => secret.active_version === null
  ).length
  const aged = group.secrets.filter((secret) =>
    rotationAgeWarn(rotationAgeDays(secret.activated_at, readAt))
  ).length
  const versions = group.secrets.reduce(
    (sum, secret) => sum + secret.versions.length,
    0
  )
  return (
    <TableRow data-group={group.key} data-expanded={open}>
      <TableCell>
        <div className="flex items-center gap-2">
          {/* A disclosure in a native table, an ordinary Tab stop; its name is the
              key. It names the rows it controls while they are in the DOM, from its first
              open on (InventoryView), so no id it names is missing. Its target fills its
              row's height, not just the key's line. */}
          <button
            type="button"
            aria-expanded={open}
            aria-controls={
              drawn
                ? group.secrets
                    .map((secret) => pathRowId(secret.path))
                    .join(" ")
                : undefined
            }
            className="relative inline-flex min-h-6 items-center gap-1 font-mono underline-offset-4 outline-none before:absolute before:inset-x-0 before:-inset-y-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onToggle}
          >
            <ChevronRightIcon
              aria-hidden="true"
              data-slot="group-chevron"
              className={cn("size-4 shrink-0", open && "rotate-90")}
            />
            {group.key}
          </button>
          <span className="text-muted-foreground">
            경로 {group.secrets.length}개
          </span>
        </div>
      </TableCell>
      <TableCell>
        <div className="flex gap-1">
          {off > 0 && <Status kind="off">활성 버전 없음 {off}</Status>}
          {aged > 0 && (
            <Status kind="warning">
              {ROTATION_AGE_WARN_DAYS}일 넘음 {aged}
            </Status>
          )}
        </div>
      </TableCell>
      {/* Its paths' reads and changes, summed. */}
      <TableCell>
        <ActivityCell
          activity={activity?.groups.get(group.key)}
          max={activity?.groupMax ?? 0}
          level="group"
          failed={failed}
        />
      </TableCell>
      <TableCell className="text-right tabular-nums">{versions}</TableCell>
      <TableCell />
      <TableCell />
    </TableRow>
  )
}

/**
 * The column sizer: a row never shown (index.css) whose cells are a path row's cells,
 * each holding, one per line, a value of every width a path row's cell there can take,
 * from every path in the inventory (lib/inventory-sizer.ts). A cell's narrowest and
 * widest are then the largest of the path rows' cells there, so the columns are as wide
 * as with every path row drawn, and drawing a group's rows at its first open moves none.
 * It is a <tfoot> of its own: in the body it would be the last row, the one every table
 * draws without a bottom rule, and the body's row queries would find it. Nothing in it
 * takes focus, and it is out of the accessibility tree.
 */
function ColumnSizer({ sizer }: { sizer: InventorySizer }) {
  return (
    <tfoot aria-hidden="true">
      <tr data-column-sizer="">
        <TableCell className={PATH_CELL}>
          <RowReveal>
            {sizer.paths.map((path) => (
              <div key={path}>
                <PathText path={path} />
              </div>
            ))}
          </RowReveal>
        </TableCell>
        <TableCell>
          <RowReveal>
            {sizer.statuses.map((status, index) => (
              <PathStatus key={index} {...status} />
            ))}
          </RowReveal>
        </TableCell>
        <TableCell>
          <RowReveal>
            {sizer.activity.map((line, index) => (
              <div key={index}>
                <ActivityCell
                  activity={line.kind === "drawn" ? line.activity : undefined}
                  max={0}
                  level="path"
                  failed={line.kind === "failed"}
                  sizing
                />
              </div>
            ))}
          </RowReveal>
        </TableCell>
        <TableCell className={COUNT_CELL}>
          <RowReveal>
            {sizer.versionCounts.map((count) => (
              <div key={count}>{count}</div>
            ))}
          </RowReveal>
        </TableCell>
        <TableCell>
          <RowReveal>
            {sizer.activatedAt.map((stamp) => (
              <div key={stamp}>{stamp}</div>
            ))}
            {sizer.activatedBy.map((name) => (
              <ActivatedBy key={name} name={name} />
            ))}
          </RowReveal>
        </TableCell>
        <TableCell>
          <RowReveal>
            {sizer.ages.map((days) => (
              <div key={days ?? "none"}>
                <RotationAge days={days} />
              </div>
            ))}
          </RowReveal>
        </TableCell>
      </tr>
    </tfoot>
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
  // 7일 활동: PostgreSQL only, read with the inventory and on its 새로고침. The window
  // is resolved when the read is made, never while rendering. A first read that failed is
  // not made again when the screen opens again — not even after a change made here
  // invalidates it (retryOnMount); 새로고침 reads it again.
  const series = useQuery({
    queryKey: queryKeys.inventorySeries,
    queryFn: () =>
      api.auditPathSeries(
        resolvePreset(LEDGER_SERIES_PRESET, Date.now()),
        SERIES_PRESET.stepSeconds
      ),
    staleTime: Infinity,
    gcTime: Infinity,
    retryOnMount: false,
  })
  const enter = useEnterAfterLoad(inventory.isPending)
  const [ageSort, setAgeSort] = React.useState<AgeSort>("none")
  const SortIcon = SORT_ICON[ageSort]
  const { expanded, toggle, setExpanded } = useInventoryExpansion()
  const groups = inventory.isSuccess
    ? groupInventory(inventory.data.secrets, ageSort)
    : []
  // Whatever data a failed re-read left, a failed series shows none.
  const activity = series.isSuccess
    ? inventoryActivity(groups, series.data)
    : null

  // 모두 펼치기 and 모두 접기 move every row at once, more than any frame budget allows at
  // a real inventory's size, so they are instant: the click marks the table,
  // which turns its transitions off; once the new rows are committed, a style read takes
  // the change with them off, and only then is the mark removed (as theme-provider.tsx
  // does for a theme change). A single group's toggle leaves no mark and animates.
  const table = React.useRef<HTMLTableElement>(null)
  React.useLayoutEffect(() => {
    const element = table.current
    if (element === null || !element.hasAttribute(INSTANT_ATTR)) return
    void getComputedStyle(element).opacity
    element.removeAttribute(INSTANT_ATTR)
  }, [expanded])

  // A group's path rows are in the DOM only while it is open, or once its own toggle has
  // opened it while the screen is up: drawn closed, the rows of hundreds of paths were
  // most of what entering the screen cost (#116). Kept after a close, they close and open
  // again over the group-toggle role as before. 모두 펼치기 draws every group's rows and
  // 모두 접기 drops them all, so after either the rows drawn are the open groups'. The
  // column sizer keeps drawing them from moving a column.
  const [mounted, setMounted] = React.useState<ReadonlySet<string>>(
    () => new Set()
  )
  // A group opened for the first time is drawn closed first, so its rows have a closed
  // style to open from: its toggle draws them, and the effect below, before the frame is
  // painted, opens the group once a layout read has given them that style.
  const firstOpen = React.useRef<string | null>(null)
  React.useLayoutEffect(() => {
    const key = firstOpen.current
    if (key === null) return
    firstOpen.current = null
    void table.current?.offsetHeight
    toggle(key)
  }, [mounted, toggle])
  const toggleGroup = (key: string, drawn: boolean) => {
    setMounted((previous) =>
      previous.has(key) ? previous : new Set(previous).add(key)
    )
    if (drawn) toggle(key)
    else firstOpen.current = key
  }
  const setAll = (keys: string[]) => {
    table.current?.setAttribute(INSTANT_ATTR, "")
    setExpanded(keys)
    setMounted(new Set())
  }

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="인벤토리"
        description="다른 운영자나 CLI 의 변경은 새로고침해야 보입니다."
      >
        <RefreshButton
          onRefresh={() => {
            void inventory.refetch()
            void series.refetch()
          }}
          fetching={inventory.isFetching || series.isFetching}
          readAt={inventory.dataUpdatedAt}
        />
      </PageHeader>
      {inventory.isPending && <Skeleton className="h-48 w-full" />}
      {inventory.isError && <ErrorAlert error={inventory.error} />}
      {inventory.isSuccess && inventory.data.secrets.length === 0 && (
        <Empty {...enter}>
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
        <div {...enter} className="flex flex-col gap-2">
          {/* Above the table, not in its header: the header rows keep their
              40 px and their column names. */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {/* A line of its own, before the legend. */}
            {series.isError && (
              <div className="basis-full">
                <ErrorAlert error={series.error} />
              </div>
            )}
            <ActivityLegend />
            {series.isSuccess && (
              <LatestReplicated at={series.data.latest_event_at} />
            )}
            <div className="ml-auto flex gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setAll(groups.map((group) => group.key))}
              >
                모두 펼치기
              </Button>
              <Button variant="outline" size="sm" onClick={() => setAll([])}>
                모두 접기
              </Button>
            </div>
          </div>
          <Table ref={table} scrollLabel="인벤토리 표">
            <TableCaption>
              묶음 {groups.length}개 · 경로{" "}
              <span data-testid="inventory-count">
                {inventory.data.secrets.length}
              </span>
              개 · ⌘K 로 경로 검색
            </TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead>경로</TableHead>
                <TableHead>상태</TableHead>
                <TableHead>{SERIES_PRESET.label} 활동</TableHead>
                <TableHead className="text-right">버전 수</TableHead>
                <TableHead>활성화 시각 {DISPLAY_TIME_ZONE_TAG}</TableHead>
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
              {groups.map((group) => {
                const open = expanded.has(group.key)
                const drawn = open || mounted.has(group.key)
                return (
                  <React.Fragment key={group.key}>
                    <GroupRow
                      group={group}
                      open={open}
                      drawn={drawn}
                      readAt={inventory.dataUpdatedAt}
                      activity={activity}
                      failed={series.isError}
                      onToggle={() => toggleGroup(group.key, drawn)}
                    />
                    {/* Drawn from the group's first open on; closed, they take no height
                      and no focus. */}
                    {(drawn ? group.secrets : []).map((secret) => (
                      <TableRow
                        key={secret.path}
                        id={pathRowId(secret.path)}
                        data-path={secret.path}
                        data-own-secret={secret.own_secret}
                        data-activated-at={secret.activated_at ?? ""}
                        data-group-of={group.key}
                        data-collapsed={!open}
                      >
                        {/* Indented to where the key starts, past its chevron. */}
                        <TableCell className={PATH_CELL}>
                          <RowReveal>
                            <a
                              className="underline-offset-4 hover:underline"
                              href={routeHref({
                                name: "secret",
                                secret: secretRefFromPath(secret.path),
                              })}
                            >
                              <PathText path={secret.path} />
                            </a>
                          </RowReveal>
                        </TableCell>
                        <TableCell>
                          <RowReveal>
                            <PathStatus
                              activeVersion={secret.active_version}
                              ownSecret={secret.own_secret}
                            />
                          </RowReveal>
                        </TableCell>
                        <TableCell>
                          <RowReveal>
                            <ActivityCell
                              activity={activity?.paths.get(secret.path)}
                              max={activity?.pathMax ?? 0}
                              level="path"
                              failed={series.isError}
                            />
                          </RowReveal>
                        </TableCell>
                        <TableCell className={COUNT_CELL}>
                          <RowReveal>{secret.versions.length}</RowReveal>
                        </TableCell>
                        <TableCell>
                          <RowReveal>
                            {/* Who activated sits under when, as in the versions table: one
                              column fewer keeps the age column on a desktop screen. */}
                            {formatTimestamp(secret.activated_at)}
                            {secret.activated_by !== null && (
                              <ActivatedBy name={secret.activated_by} />
                            )}
                          </RowReveal>
                        </TableCell>
                        <TableCell>
                          <RowReveal>
                            {/* Measured at the read the table shows, not at render. */}
                            <RotationAge
                              days={rotationAgeDays(
                                secret.activated_at,
                                inventory.dataUpdatedAt
                              )}
                            />
                          </RowReveal>
                        </TableCell>
                      </TableRow>
                    ))}
                  </React.Fragment>
                )
              })}
            </TableBody>
            <ColumnSizer
              sizer={inventorySizer(
                inventory.data.secrets,
                activity?.paths,
                series.isError,
                inventory.dataUpdatedAt
              )}
            />
          </Table>
        </div>
      )}
    </div>
  )
}
