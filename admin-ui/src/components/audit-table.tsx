import { Badge } from "@/components/ui/badge"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import type { AuditItem } from "@/lib/api-types"
import { ADMIN_PROVENANCE } from "@/lib/constants"
import { formatTimestamp } from "@/lib/format"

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
  if (kind === "keyless") return <Badge variant="destructive">키 없음</Badge>
  if (kind === "keyless-admin")
    return <Badge variant="secondary">키 없음 ({ADMIN_PROVENANCE})</Badge>
  if (item.can_decrypt === true) return <Badge variant="outline">키 있음</Badge>
  return <span className="text-muted-foreground">—</span>
}

export function AuditTable({ items }: { items: AuditItem[] }) {
  return (
    <Table scrollLabel="감사 이벤트 표">
      <TableHeader>
        <TableRow>
          <TableHead>시각</TableHead>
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
        {items.map((item) => {
          const kind = keylessKind(item)
          return (
            <TableRow
              key={item.stream_entry_id}
              data-entry-id={item.stream_entry_id}
              data-keyless={kind ?? undefined}
              data-own-secret={item.own_secret || undefined}
              className="data-[keyless=keyless]:bg-destructive/10 data-[own-secret=true]:bg-destructive/5"
            >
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
                  <Badge variant="outline" className="ml-1">
                    자기 시크릿
                  </Badge>
                )}
              </TableCell>
              <TableCell className="font-mono">{item.version ?? "—"}</TableCell>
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
          )
        })}
      </TableBody>
    </Table>
  )
}
