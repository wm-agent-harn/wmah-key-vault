import { useQuery } from "@tanstack/react-query"
import { GitCommitHorizontalIcon, Undo2Icon } from "lucide-react"

import { ErrorAlert } from "@/components/error-alert"
import { RefreshButton } from "@/components/page-header"
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { EMPTY_AUDIT_FILTERS, type ApiClient } from "@/lib/api"
import type { VersionView } from "@/lib/api-types"
import {
  AUDIT_PAGE_MAX_LIMIT,
  DISPLAY_TIME_ZONE_TAG,
  VERSION_HISTORY_MAX_PAGES,
} from "@/lib/constants"
import { formatTimestamp } from "@/lib/format"
import {
  activationHistory,
  type History,
  type HistoryEntry,
  type HistoryEvent,
} from "@/lib/history"
import { useEnterAfterLoad } from "@/lib/motion"
import { queryKeys } from "@/lib/query"
import { useApi } from "@/session"

const LIFECYCLE_ACTIONS = ["secret_activate", "secret_deactivate"] as const

/**
 * Every activation and switch-off of `path`, newest pages first: one action-filtered walk
 * per action (lifecycle rows are a path's few, never buried under its reads), each up to
 * VERSION_HISTORY_MAX_PAGES pages. PostgreSQL only.
 */
async function readHistory(
  api: ApiClient,
  path: string
): Promise<{ events: HistoryEvent[]; truncated: boolean }> {
  const events: HistoryEvent[] = []
  let truncated = false
  for (const action of LIFECYCLE_ACTIONS) {
    let cursor: string | null = null
    for (let page = 0; page < VERSION_HISTORY_MAX_PAGES; page += 1) {
      const read = await api.audit(
        { ...EMPTY_AUDIT_FILTERS, path, action },
        { limit: AUDIT_PAGE_MAX_LIMIT, cursor }
      )
      events.push(...read.items)
      cursor = read.next_cursor
      if (cursor === null) break
    }
    if (cursor !== null) truncated = true
  }
  return { events, truncated }
}

function entryText(entry: HistoryEntry): string {
  const prior = entry.prior ?? "없음"
  switch (entry.kind) {
    case "activate":
      return `${entry.version} 활성 (${prior} → ${entry.version})`
    case "rollback":
      return `${entry.version}로 롤백 (${prior} → ${entry.version})`
    case "off":
      return `꺼짐 (${prior} → 없음)`
  }
}

// The lanes' hatch: a switched-off stretch is grey and striped, never colour alone.
const OFF_HATCH = {
  backgroundImage:
    "repeating-linear-gradient(135deg, transparent 0 3px, var(--muted-foreground) 3px 4px)",
}

function Lanes({
  history,
  versions,
}: {
  history: History
  versions: string[]
}) {
  const from = Math.min(
    ...history.segments.map((segment) => segment.from),
    ...history.offs.map((off) => off.from)
  )
  const to = Math.max(
    ...history.segments.map((segment) => segment.to),
    ...history.offs.map((off) => off.to)
  )
  const span = Math.max(1, to - from)
  const position = (start: number, end: number) => ({
    left: `${((start - from) / span) * 100}%`,
    width: `max(2px, ${((end - start) / span) * 100}%)`,
  })
  // The path's versions in their own order, then any the vault no longer holds.
  const named = new Set(history.segments.map((segment) => segment.version))
  const lanes = [
    ...versions.filter((version) => named.has(version)),
    ...[...named].filter((version) => !versions.includes(version)),
  ]
  return (
    // The text list below says all of this; the drawing is for the eye only.
    <div aria-hidden="true" className="flex flex-col gap-1">
      {lanes.map((version) => (
        <div
          key={version}
          className="grid grid-cols-[minmax(0,8rem)_1fr] items-center gap-2"
        >
          <span className="truncate font-mono text-xs">{version}</span>
          <div className="relative h-4 bg-muted">
            {history.segments
              .filter((segment) => segment.version === version)
              .map((segment) => (
                <span
                  key={segment.from}
                  className="absolute inset-y-0 bg-chart-1"
                  style={position(segment.from, segment.to)}
                >
                  {segment.rollback && (
                    <span className="absolute -top-1 left-0 grid size-3.5 place-items-center bg-background">
                      <Undo2Icon className="size-3 text-foreground" />
                    </span>
                  )}
                </span>
              ))}
          </div>
        </div>
      ))}
      {history.offs.length > 0 && (
        <div className="grid grid-cols-[minmax(0,8rem)_1fr] items-center gap-2">
          <span className="text-xs">꺼짐</span>
          <div className="relative h-4 bg-muted">
            {history.offs.map((off) => (
              <span
                key={off.from}
                className="absolute inset-y-0 border border-muted-foreground"
                style={{ ...position(off.from, off.to), ...OFF_HATCH }}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function HistoryList({ entries }: { entries: HistoryEntry[] }) {
  return (
    <ol
      data-testid="version-history-list"
      aria-label={`활성 전환 이력 ${DISPLAY_TIME_ZONE_TAG}`}
      className="flex flex-col gap-1 text-sm"
    >
      {entries.map((entry) => (
        <li
          key={entry.id}
          data-history-kind={entry.kind}
          className="flex flex-wrap items-baseline gap-x-3"
        >
          <time dateTime={entry.at} className="tabular-nums">
            {formatTimestamp(entry.at)}
          </time>
          <span className="font-mono">{entryText(entry)}</span>
          {entry.actor && (
            <span className="text-muted-foreground">{entry.actor}</span>
          )}
        </li>
      ))}
    </ol>
  )
}

/**
 * Version history: which version was active when, from the path's lifecycle audit rows — read when the
 * page opens and on its own 새로고침, never from the vault. The card is drawn from the
 * page's first frame; the history is read and drawn once the detail has the versions
 * it is drawn against.
 */
export function VersionTimeline({
  path,
  versions,
}: {
  path: string
  // null while the page's detail is still being read.
  versions: VersionView[] | null
}) {
  const api = useApi()
  const read = useQuery({
    queryKey: queryKeys.secretHistory(path),
    queryFn: () => readHistory(api, path),
    enabled: versions !== null,
  })
  // Measured up to the read, not to the render: rendering never reads the clock.
  const history =
    read.isSuccess && versions !== null
      ? activationHistory(read.data, versions, read.dataUpdatedAt)
      : null
  const loading = history === null && !read.isError
  const enter = useEnterAfterLoad(loading)
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <GitCommitHorizontalIcon aria-hidden="true" />
          활성 전환 이력
        </CardTitle>
        <CardDescription>
          PostgreSQL 감사 투영의 활성 전환·끄기 행 · 줄마다 버전, 빗금은 꺼짐,
          화살표 표시는 롤백 · 시각 {DISPLAY_TIME_ZONE_TAG}
        </CardDescription>
        <CardAction>
          <RefreshButton
            onRefresh={() => read.refetch()}
            fetching={read.isFetching}
            readAt={read.dataUpdatedAt}
          />
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {loading && <Skeleton className="h-24 w-full" />}
        {read.isError && <ErrorAlert error={read.error} />}
        {history !== null && history.entries.length === 0 && (
          <p {...enter} data-testid="version-history-empty" className="text-sm">
            기록된 활성 전환이 없습니다 — 투영 첫 기록 이전 이력 없음.
          </p>
        )}
        {history !== null &&
          versions !== null &&
          history.entries.length > 0 && (
            <div {...enter} className="flex flex-col gap-3">
              <Lanes
                history={history}
                versions={versions.map((version) => version.version)}
              />
              <HistoryList entries={history.entries} />
              <p className="text-xs text-muted-foreground">
                {history.truncated
                  ? `동작마다 최근 ${VERSION_HISTORY_MAX_PAGES * AUDIT_PAGE_MAX_LIMIT}건까지만 읽었습니다 — 그 앞은 감사 화면에서 path 와 action 으로 봅니다.`
                  : "투영 첫 기록 이전 이력 없음 — 감사 파이프라인 전의 전환은 보이지 않습니다."}
              </p>
            </div>
          )}
      </CardContent>
    </Card>
  )
}
