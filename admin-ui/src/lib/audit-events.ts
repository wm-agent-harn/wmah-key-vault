// What an audit event is called where a screen names it for a person. The audit table and
// its filters show the recorded values themselves (event_type, operation).

import type { StatusKind } from "@/components/status"

const READ_LABELS: Record<string, string> = {
  read: "읽기",
  reveal: "평문 보기",
  inspect: "조회",
  list: "목록 조회",
}

const EVENT_LABELS: Record<string, string> = {
  secret_write: "쓰기",
  secret_activate: "활성화",
  secret_deactivate: "끄기",
  secret_delete: "삭제",
  permission_denied: "권한 거부",
  decrypt_failure: "복호화 실패",
}

/** An event the vault starts recording later is shown as it is recorded. */
export function eventLabel(event: {
  event_type: string
  operation: string | null
}): string {
  if (event.event_type === "read_access")
    return READ_LABELS[event.operation ?? ""] ?? event.event_type
  return EVENT_LABELS[event.event_type] ?? event.event_type
}

/** The two event types the ledger calls a finding are marked as one; the rest are plain. */
export function eventStatus(event: { event_type: string }): StatusKind | null {
  return event.event_type === "permission_denied" ||
    event.event_type === "decrypt_failure"
    ? "risk"
    : null
}
