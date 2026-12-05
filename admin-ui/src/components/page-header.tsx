import * as React from "react"
import { RefreshCwIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { DISPLAY_TIME_ZONE_LABEL } from "@/lib/constants"
import { formatReadStamp } from "@/lib/format"

export function PageHeader({
  title,
  description,
  children,
}: {
  title: React.ReactNode
  description?: React.ReactNode
  children?: React.ReactNode
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="flex min-w-0 flex-col gap-1">
        <h1 className="text-2xl font-normal tracking-tight">{title}</h1>
        {description && (
          <p className="max-w-prose text-sm text-muted-foreground">
            {description}
          </p>
        )}
      </div>
      {children && (
        <div className="flex flex-wrap items-center gap-2">{children}</div>
      )}
    </div>
  )
}

/**
 * When the data on screen was read. Nothing re-reads on its own (every read is an audit
 * event), so this time is how old the screen is.
 */
export function LastRead({ readAt }: { readAt: number }) {
  // The day the stamp is shown on: taken when it mounts, and RefreshButton remounts it on
  // every read, so a screen reopened the next day shows the read's date.
  const [shownAt] = React.useState(() => Date.now())
  if (readAt === 0) return null
  return (
    <span
      className="text-sm text-muted-foreground tabular-nums"
      data-testid="last-read"
    >
      마지막 읽음{" "}
      <time dateTime={new Date(readAt).toISOString()}>
        {formatReadStamp(readAt, shownAt)}
      </time>{" "}
      {DISPLAY_TIME_ZONE_LABEL}
    </span>
  )
}

/** The only way a screen re-reads: an explicit press. Each press is recorded in the audit stream. */
export function RefreshButton({
  onRefresh,
  fetching,
  readAt,
}: {
  onRefresh: () => void
  fetching: boolean
  /** epoch ms of the last successful read (TanStack Query's `dataUpdatedAt`; 0 = none). */
  readAt: number
}) {
  // A box of its own: inside a grid cell (CardAction) a fragment's two children would
  // touch.
  return (
    <div className="flex items-center gap-2">
      <LastRead key={readAt} readAt={readAt} />
      <Button
        variant="outline"
        size="sm"
        onClick={onRefresh}
        disabled={fetching}
      >
        {fetching ? (
          <Spinner data-icon="inline-start" />
        ) : (
          <RefreshCwIcon data-icon="inline-start" />
        )}
        새로고침
      </Button>
    </div>
  )
}
