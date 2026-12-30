import * as React from "react"
import {
  hashKey,
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query"

import { AuditFilterBar } from "@/components/audit-filters"
import { AuditHistogram, type ReadBuckets } from "@/components/audit-histogram"
import { AuditTable } from "@/components/audit-table"
import { ErrorAlert } from "@/components/error-alert"
import { PageHeader, RefreshButton } from "@/components/page-header"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import {
  EMPTY_AUDIT_FILTERS,
  isoToLocalInput,
  type AuditFilters,
} from "@/lib/api"
import type { AuditPage } from "@/lib/api-types"
import {
  appliedConditions,
  describeWindow,
  histogramBucketSeconds,
  rangeLabel,
  resolveWindow,
  type AuditRange,
  type AuditWindow,
  type Bounds,
} from "@/lib/audit-range"
import {
  AUDIT_DEFAULT_PRESET,
  AUDIT_PAGE_SIZE,
  STALE_ATTR,
  STALE_STATUS_TEXT,
} from "@/lib/constants"
import { useEnterAfterLoad } from "@/lib/motion"
import { queryKeys } from "@/lib/query"
import type { AuditLink } from "@/lib/route"
import { useApi, useSession } from "@/session"

// The first page carries the time it was read: 더 보기 adds older rows to the same
// search, so it must not move the screen's 마지막 읽음. It carries its search's key too:
// the table is the rows of that search, kept while a new one reads.
type ReadPage = AuditPage & { readAt?: number; searchKey?: string }

const STALE = { [STALE_ATTR]: "" }

/** `[since, until)` exactly, as 직접 지정: its inputs hold the bounds' KST wall clocks. */
function exactWindow(bounds: Bounds): AuditWindow {
  return {
    range: {
      kind: "custom",
      sinceLocal: isoToLocalInput(bounds.since),
      untilLocal: isoToLocalInput(bounds.until),
    },
    ...bounds,
  }
}

function AppliedBar({
  appliedWindow,
  conditions,
  bucketsRead,
  hiddenRunnerReads,
}: {
  appliedWindow: AuditWindow
  conditions: AuditFilters
  // Whether the histogram reads this window at all: the hidden count comes with it alone.
  bucketsRead: boolean
  // This search's own count; undefined until it lands, or when it is not read.
  hiddenRunnerReads: number | undefined
}) {
  const chips = appliedConditions(conditions)
  return (
    <div
      data-testid="audit-applied"
      data-since={appliedWindow.since}
      data-until={appliedWindow.until}
      className="flex flex-wrap items-center gap-x-3 gap-y-1 border-l-2 border-primary bg-muted px-3 py-2 text-sm"
    >
      <span className="font-medium">
        적용 중 · {rangeLabel(appliedWindow.range)}
      </span>
      <span>{describeWindow(appliedWindow)}</span>
      {(chips.length > 0 || !conditions.hideRunnerReads) && (
        <span>
          {chips.length === 0
            ? "조건 없음"
            : chips.map((chip) => `${chip.field} = ${chip.value}`).join(" · ")}
        </span>
      )}
      {conditions.hideRunnerReads && (
        <span data-testid="audit-runner-reads">
          {hiddenRunnerReads !== undefined
            ? `자동 읽기 ${hiddenRunnerReads}건 숨김`
            : bucketsRead
              ? "자동 읽기 숨김 켬"
              : "자동 읽기 숨김 켬 · 건수 없음 (분포를 읽지 않음)"}
        </span>
      )}
    </div>
  )
}

/**
 * The audit search. Opened from a link (`#/audit?since&until&action`, lib/route.ts) it
 * starts on that window exactly, as 직접 지정, with that action; otherwise on the default
 * preset. Either way it is only the start: later choices re-search in place.
 */
export function AuditView({ link }: { link?: AuditLink }) {
  const api = useApi()
  const limits = useSession().audit_limits
  const queryClient = useQueryClient()
  // The window is resolved when it is applied and kept: rendering never reads the clock.
  const [appliedWindow, setAppliedWindow] = React.useState<AuditWindow>(() =>
    link
      ? exactWindow(link)
      : resolveWindow({ kind: "preset", id: AUDIT_DEFAULT_PRESET }, Date.now())
  )
  const [conditions, setConditions] = React.useState<AuditFilters>(() =>
    link ? { ...EMPTY_AUDIT_FILTERS, action: link.action } : EMPTY_AUDIT_FILTERS
  )
  // Bumped when a bar narrows the window, so the filter bar opens on it as 직접 지정.
  const [narrowings, setNarrowings] = React.useState(0)
  const filters: AuditFilters = {
    ...conditions,
    since: appliedWindow.since,
    until: appliedWindow.until,
  }
  const searchKey = hashKey(queryKeys.audit(filters))
  // The histogram counts the same search over the same window; null = not drawn, not read.
  const step = histogramBucketSeconds(appliedWindow, limits)
  const bucketsQueryKey = queryKeys.auditBuckets(filters, step ?? 0)
  const bucketsKey = hashKey(bucketsQueryKey)
  const search = useInfiniteQuery({
    queryKey: queryKeys.audit(filters),
    queryFn: async ({ pageParam, queryKey }): Promise<ReadPage> => {
      const page = await api.audit(filters, {
        limit: AUDIT_PAGE_SIZE,
        cursor: pageParam,
      })
      return pageParam === null
        ? { ...page, readAt: Date.now(), searchKey: hashKey(queryKey) }
        : page
    },
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.next_cursor,
    // A new search keeps the last results on screen, marked stale, until its own land
    // — never a skeleton. The placeholder is the last search that had data, not the one
    // before: after a failed search the next one shows the last results that landed
    // (TanStack keeps the last query with defined data). Its first page keeps its
    // readAt, so 마지막 읽음 stays the time those results were read.
    placeholderData: keepPreviousData,
  })
  const counts = useQuery({
    queryKey: bucketsQueryKey,
    queryFn: async (): Promise<ReadBuckets> => ({
      ...(await api.auditBuckets(filters, step ?? 0)),
      readAt: Date.now(),
    }),
    enabled: step !== null,
    // As the table's search does: the last counts drawn stay, marked, until the new ones
    // land.
    placeholderData: keepPreviousData,
  })
  // The runner reads this search's own counts left out: none while another search's stand
  // in, and none when the counts are not read at all.
  const hiddenRunnerReads =
    step !== null && counts.isSuccess && !counts.isPlaceholderData
      ? counts.data.hidden_runner_reads
      : undefined
  const stale = search.isPlaceholderData
  const staleId = React.useId()
  const enter = useEnterAfterLoad(search.isPending)

  /** Shows a window and searches it. The same search again (a preset still inside its
   * step) is re-read in place, table and histogram — every press is a read. */
  function show(nextWindow: AuditWindow, nextConditions: AuditFilters) {
    const nextFilters = {
      ...nextConditions,
      since: nextWindow.since,
      until: nextWindow.until,
    }
    const nextStep = histogramBucketSeconds(nextWindow, limits)
    setAppliedWindow(nextWindow)
    setConditions(nextConditions)
    if (hashKey(queryKeys.audit(nextFilters)) === searchKey) {
      void search.refetch()
    }
    const nextBucketsKey = queryKeys.auditBuckets(nextFilters, nextStep ?? 0)
    if (nextStep !== null && hashKey(nextBucketsKey) === bucketsKey) {
      // The counts are their own query; the same window is re-read in place.
      void queryClient.refetchQueries({ queryKey: nextBucketsKey, exact: true })
    }
  }

  /** Resolves the window now and searches. */
  function apply(range: AuditRange, nextConditions: AuditFilters) {
    show(resolveWindow(range, Date.now()), nextConditions)
  }

  /** A bar's `[start, end)`, exactly, as 직접 지정 — the table and the histogram re-read. */
  function narrow(bounds: Bounds) {
    show(exactWindow(bounds), conditions)
    setNarrowings((count) => count + 1)
  }

  const items = search.data?.pages.flatMap((page) => page.items) ?? []
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="감사">
        <RefreshButton
          onRefresh={() => apply(appliedWindow.range, conditions)}
          fetching={search.isFetching}
          readAt={search.data?.pages[0]?.readAt ?? 0}
        />
      </PageHeader>
      <Card>
        <CardContent>
          <AuditFilterBar
            key={narrowings}
            appliedWindow={appliedWindow}
            conditions={conditions}
            onApply={apply}
          />
        </CardContent>
      </Card>
      <AppliedBar
        appliedWindow={appliedWindow}
        conditions={conditions}
        bucketsRead={step !== null}
        hiddenRunnerReads={hiddenRunnerReads}
      />
      <AuditHistogram query={counts} step={step} onNarrow={narrow} />
      {search.isPending && <Skeleton className="h-48 w-full" />}
      {search.isError && <ErrorAlert error={search.error} />}
      {/* The live status is always in the page, so a change to it is announced, and outside
          the busy results, whose changes a screen reader may hold back. While the last
          results stand in it says so, and no count is given: that count is not the new
          search's. */}
      <p className="text-sm text-muted-foreground">
        <span id={staleId} role="status" data-testid="audit-stale">
          {stale ? STALE_STATUS_TEXT : ""}
        </span>
        {search.isSuccess && !stale && (
          <>
            <span data-testid="audit-row-count">{items.length}</span>건
            {search.hasNextPage && " · 더 있음"}
          </>
        )}
      </p>
      {search.isSuccess && (
        // Stale results stay readable and in reach — not inert, which would also hide them
        // from axe — muted, busy and described by the status; 더 보기 would page
        // the old search and the empty sentence would name the new window, so neither shows.
        <div
          data-testid="audit-results"
          aria-busy={stale || undefined}
          {...(stale ? STALE : {})}
          {...enter}
          className="flex flex-col gap-4"
        >
          {items.length > 0 ? (
            // Keyed by the search whose rows it shows: an open raw event stays open while
            // they stand in for a new search, and closes when that search's rows land.
            <AuditTable
              key={search.data.pages[0]?.searchKey}
              items={items}
              describedBy={stale ? staleId : undefined}
            />
          ) : (
            !stale && <p className="text-sm">이벤트 없음</p>
          )}
          {!stale && search.hasNextPage && (
            <div className="flex justify-center">
              <Button
                variant="outline"
                onClick={() => search.fetchNextPage()}
                disabled={search.isFetchingNextPage}
              >
                {search.isFetchingNextPage && (
                  <Spinner data-icon="inline-start" />
                )}
                더 보기
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
