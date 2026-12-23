import { describe, expect, it } from "vitest"

import { eventLabel, eventStatus } from "@/lib/audit-events"

describe("eventLabel", () => {
  it.each([
    ["read_access", "read", "읽기"],
    ["read_access", "reveal", "평문 보기"],
    ["read_access", "inspect", "조회"],
    ["read_access", "list", "목록 조회"],
    ["secret_write", null, "쓰기"],
    ["secret_activate", null, "활성화"],
    ["secret_deactivate", null, "끄기"],
    ["secret_delete", null, "삭제"],
    // A refusal is named as one, whatever it refused.
    ["permission_denied", "read", "권한 거부"],
    ["decrypt_failure", "read", "복호화 실패"],
  ])("%s (%s) is %s", (event_type, operation, label) => {
    expect(eventLabel({ event_type, operation })).toBe(label)
  })

  it("shows what it has no name for as it is recorded", () => {
    expect(eventLabel({ event_type: "secret_rotate", operation: null })).toBe(
      "secret_rotate"
    )
    expect(eventLabel({ event_type: "read_access", operation: null })).toBe(
      "read_access"
    )
  })
})

describe("eventStatus", () => {
  it("marks the two findings of the ledger and nothing else", () => {
    const marked = [
      "read_access",
      "secret_write",
      "secret_activate",
      "secret_deactivate",
      "secret_delete",
      "permission_denied",
      "decrypt_failure",
    ].filter((event_type) => eventStatus({ event_type }) !== null)
    expect(marked).toEqual(["permission_denied", "decrypt_failure"])
  })
})
