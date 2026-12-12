import * as React from "react"
import { ChevronRightIcon } from "lucide-react"

import { Status } from "@/components/status"
import { Button } from "@/components/ui/button"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import type { AuditItem } from "@/lib/api-types"
import { ADMIN_PROVENANCE, DISPLAY_TIME_ZONE_TAG } from "@/lib/constants"
import { formatTimestamp } from "@/lib/format"

const COLUMN_COUNT = 11

/** "keyless" when the event happened without the master key; "keyless-admin" when that
 * was this app's own metadata read, which is expected and counted apart. */
export function keylessKind(
  item: Pick<AuditItem, "can_decrypt" | "provenance">
): "keyless" | "keyless-admin" | null {
  if (item.can_decrypt !== false) return null
  return item.provenance === ADMIN_PROVENANCE ? "keyless-admin" : "keyless"
}

function KeyCell({ item }: { item: AuditItem }) {
  const kind = keylessKind(item)
  if (kind === "keyless") return <Status kind="risk">키 없음</Status>
  if (kind === "keyless-admin")
    return <Status kind="neutral">키 없음 ({ADMIN_PROVENANCE})</Status>
  if (item.can_decrypt === true) return <Status kind="ok">키 있음</Status>
  return <span className="text-muted-foreground">—</span>
}

const TRANSITION_EVENTS = ["secret_activate", "secret_deactivate"]

/** The event as the API returned it: every field, in the API's order, null as null. */
function RawEvent({ id, item }: { id: string; item: AuditItem }) {
  return (
    <div id={id} className="flex flex-col gap-2 py-1 whitespace-normal">
      {TRANSITION_EVENTS.includes(item.event_type) && (
        <p data-testid="audit-transition" className="font-mono">
          {item.prior_active_version ?? "(없음)"} →{" "}
          {item.active_version ?? "(없음)"}
        </p>
      )}
      <dl
        data-testid="audit-raw"
        className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-0.5 font-mono text-xs"
      >
        {Object.entries(item).map(([key, value]) => (
          <React.Fragment key={key}>
            <dt className="text-muted-foreground">{key}</dt>
            <dd className="break-all">
              {value === null ? "null" : String(value)}
            </dd>
          </React.Fragment>
        ))}
      </dl>
    </div>
  )
}

export function AuditTable({
  items,
  describedBy,
}: {
  items: AuditItem[]
  // The id of what describes the table: the audit screen's status while these rows are
  // the last search's (#33). It is a description, so the table's name never changes.
  describedBy?: string
}) {
  const idBase = React.useId()
  const [expanded, setExpanded] = React.useState<ReadonlySet<string>>(
    () => new Set()
  )

  function toggle(id: string) {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }

  return (
    <Table
      scrollLabel="감사 이벤트 표"
      density="compact"
      aria-describedby={describedBy}
    >
      <TableHeader>
        <TableRow>
          <TableHead>
            <span className="sr-only">원본</span>
          </TableHead>
          <TableHead>시각 {DISPLAY_TIME_ZONE_TAG}</TableHead>
          <TableHead>이벤트</TableHead>
          <TableHead>operation</TableHead>
          <TableHead>결과</TableHead>
          <TableHead>경로 / prefix</TableHead>
          <TableHead>버전</TableHead>
          <TableHead>actor</TableHead>
          <TableHead>provenance</TableHead>
          <TableHead>사유</TableHead>
          <TableHead>키</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {items.map((item, index) => {
          const kind = keylessKind(item)
          const open = expanded.has(item.stream_entry_id)
          const detailId = `${idBase}-${index}`
          return (
            <React.Fragment key={item.stream_entry_id}>
              <TableRow
                data-entry-id={item.stream_entry_id}
                data-keyless={kind ?? undefined}
                data-own-secret={item.own_secret || undefined}
              >
                <TableCell className="w-8 px-1">
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="원본 보기"
                    aria-expanded={open}
                    aria-controls={detailId}
                    onClick={() => toggle(item.stream_entry_id)}
                  >
                    <ChevronRightIcon
                      aria-hidden="true"
                      className={open ? "rotate-90" : undefined}
                    />
                  </Button>
                </TableCell>
                <TableCell className="tabular-nums">
                  {formatTimestamp(item.occurred_at)}
                </TableCell>
                <TableCell>{item.event_type}</TableCell>
                <TableCell>{item.operation ?? "—"}</TableCell>
                <TableCell>{item.outcome ?? "—"}</TableCell>
                <TableCell className="font-mono">
                  {item.secret_path ??
                    (item.prefix ? `${item.prefix}/*` : "(전체)")}
                  {item.own_secret && (
                    <Status kind="warning" className="ml-2">
                      자기 시크릿
                    </Status>
                  )}
                </TableCell>
                <TableCell className="font-mono">
                  {item.version ?? "—"}
                </TableCell>
                <TableCell>{item.actor ?? "—"}</TableCell>
                <TableCell className="font-mono">
                  {item.provenance ?? "—"}
                </TableCell>
                <TableCell className="max-w-64 whitespace-normal">
                  {item.reason ?? "—"}
                </TableCell>
                <TableCell>
                  <KeyCell item={item} />
                </TableCell>
              </TableRow>
              {open && (
                <TableRow
                  data-entry-detail={item.stream_entry_id}
                  className="hover:bg-transparent"
                >
                  <TableCell colSpan={COLUMN_COUNT}>
                    <RawEvent id={detailId} item={item} />
                  </TableCell>
                </TableRow>
              )}
            </React.Fragment>
          )
        })}
      </TableBody>
    </Table>
  )
}
