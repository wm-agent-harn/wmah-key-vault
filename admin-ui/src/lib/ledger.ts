// The overview's 점검 원장: one row per audit signal, in the order to look at them, each
// with its recent and all-time figure and a verdict on the recent one.

import type { AuditBucket, Overview } from "@/lib/api-types"
import { ADMIN_PROVENANCE, OVERVIEW_WINDOW_HOURS } from "@/lib/constants"

type AuditCounts = Overview["audit"]

export type LedgerRowId =
  | "keyless"
  | "denied"
  | "decrypt-failures"
  | "read-access"
  | "keyed"
  | "unobserved"
  | "keyless-admin-ui"
  | "audit-total"

export type LedgerRow = {
  id: LedgerRowId
  label: string
  // "watch": a recent event is a finding; "noise": this app's own reads; "context": a
  // figure to read the others by.
  role: "watch" | "noise" | "context"
  // The recent figure and its data-kpi (none for the audit total, which is all-time only).
  recent: { count: keyof AuditCounts; kpi: string } | null
  total: { count: keyof AuditCounts; kpi: string }
  // The bucket count its sparkline draws (GET /audit/buckets), for the signals that have one.
  series?: Exclude<keyof AuditBucket, "start">
  // The audit search's `action` that lists exactly the rows the recent figure counts, for
  // the rows a search can reproduce: the overview links that figure to 감사 with it.
  searchAction?: string
}

export const LEDGER_ROWS: readonly LedgerRow[] = [
  {
    id: "keyless",
    label: `키 없는 접근 (${ADMIN_PROVENANCE} 제외)`,
    role: "watch",
    recent: { count: "keyless_24h", kpi: "keyless" },
    total: { count: "keyless", kpi: "keyless-total" },
    series: "keyless",
  },
  {
    id: "denied",
    label: "권한 거부 (permission_denied)",
    role: "watch",
    recent: { count: "denied_24h", kpi: "denied-24h" },
    total: { count: "denied", kpi: "denied" },
    series: "denied",
    searchAction: "permission_denied",
  },
  {
    id: "decrypt-failures",
    label: "복호화 실패 (decrypt_failure)",
    role: "watch",
    recent: { count: "decrypt_failures_24h", kpi: "decrypt-failures-24h" },
    total: { count: "decrypt_failures", kpi: "decrypt-failures" },
    series: "decrypt_failures",
    searchAction: "decrypt_failure",
  },
  {
    id: "read-access",
    label: "읽기 접근 (read_access)",
    role: "context",
    recent: { count: "read_access_24h", kpi: "read-access" },
    total: { count: "read_access", kpi: "read-access-total" },
    series: "read_access",
    searchAction: "read_access",
  },
  {
    id: "keyed",
    label: "키 있는 접근",
    role: "context",
    recent: { count: "keyed_24h", kpi: "keyed" },
    total: { count: "keyed", kpi: "keyed-total" },
  },
  {
    id: "unobserved",
    label: "키 여부 미기록",
    role: "context",
    recent: { count: "unobserved_24h", kpi: "unobserved" },
    total: { count: "unobserved", kpi: "unobserved-total" },
  },
  {
    id: "keyless-admin-ui",
    label: `${ADMIN_PROVENANCE} 키 없는 조회 (별도)`,
    role: "noise",
    recent: { count: "keyless_admin_ui_24h", kpi: "keyless-admin-ui" },
    total: { count: "keyless_admin_ui", kpi: "keyless-admin-ui-total" },
  },
  {
    id: "audit-total",
    label: "감사 이벤트",
    role: "context",
    recent: null,
    total: { count: "total", kpi: "audit-total" },
  },
]

export type LedgerVerdict = {
  kind: "risk" | "ok" | "neutral"
  label: string
}

/**
 * A row's verdict, judged on the recent window only: an event older than that is context
 * (the 전체 column), not something to act on today.
 */
export function ledgerVerdict(
  row: LedgerRowId,
  overview: Pick<Overview, "audit">
): LedgerVerdict {
  const definition = LEDGER_ROWS.find((item) => item.id === row)
  if (definition === undefined) throw new RangeError(`no ledger row ${row}`)
  switch (definition.role) {
    case "watch": {
      const recent = definition.recent
        ? overview.audit[definition.recent.count]
        : 0
      return recent > 0
        ? { kind: "risk", label: "확인 필요" }
        : { kind: "ok", label: `최근 ${OVERVIEW_WINDOW_HOURS}시간 없음` }
    }
    case "noise":
      return { kind: "neutral", label: "정상 소음" }
    case "context":
      return { kind: "neutral", label: "참고" }
  }
}
