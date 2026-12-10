import { describe, expect, it } from "vitest"

import type { Overview } from "@/lib/api-types"
import { LEDGER_ROWS, ledgerVerdict, type LedgerRowId } from "@/lib/ledger"

const QUIET: Overview["audit"] = {
  total: 0,
  lifecycle: 0,
  access: 0,
  read_access_24h: 0,
  keyed_24h: 0,
  keyless_24h: 0,
  keyless_admin_ui_24h: 0,
  unobserved_24h: 0,
  denied: 0,
  decrypt_failures: 0,
  keyless: 0,
  keyless_admin_ui: 0,
  read_access: 0,
  keyed: 0,
  unobserved: 0,
  denied_24h: 0,
  decrypt_failures_24h: 0,
}

function counts(audit: Partial<Overview["audit"]>) {
  return { audit: { ...QUIET, ...audit } }
}

describe("LEDGER_ROWS", () => {
  it("lists the signals in the order to look at them", () => {
    expect(LEDGER_ROWS.map((row) => row.id)).toEqual([
      "keyless",
      "denied",
      "decrypt-failures",
      "read-access",
      "keyed",
      "unobserved",
      "keyless-admin-ui",
      "audit-total",
    ])
  })

  it("links only the three recent figures an audit search reproduces", () => {
    expect(
      LEDGER_ROWS.flatMap((row) =>
        row.searchAction === undefined ? [] : [[row.id, row.searchAction]]
      )
    ).toEqual([
      ["denied", "permission_denied"],
      ["decrypt-failures", "decrypt_failure"],
      ["read-access", "read_access"],
    ])
    // A link opens the recent window: a row without a recent figure has none to link.
    for (const row of LEDGER_ROWS) {
      if (row.searchAction !== undefined)
        expect(row.recent, row.id).not.toBeNull()
    }
  })

  it("gives every figure its own data-kpi", () => {
    const kpis = LEDGER_ROWS.flatMap((row) => [
      ...(row.recent ? [row.recent.kpi] : []),
      row.total.kpi,
    ])
    expect(new Set(kpis).size).toBe(kpis.length)
  })
})

describe("ledgerVerdict", () => {
  const watched: [
    LedgerRowId,
    keyof Overview["audit"],
    keyof Overview["audit"],
  ][] = [
    ["keyless", "keyless_24h", "keyless"],
    ["denied", "denied_24h", "denied"],
    ["decrypt-failures", "decrypt_failures_24h", "decrypt_failures"],
  ]

  it.each(watched)(
    "%s needs a look when the last 24 hours have one",
    (row, recent, total) => {
      expect(ledgerVerdict(row, counts({ [recent]: 1, [total]: 1 }))).toEqual({
        kind: "risk",
        label: "확인 필요",
      })
    }
  )

  it.each(watched)(
    "%s is clear when the last 24 hours have none, however many are older",
    (row, _recent, total) => {
      expect(ledgerVerdict(row, counts({ [total]: 7 }))).toEqual({
        kind: "ok",
        label: "최근 24시간 없음",
      })
    }
  )

  it("calls this app's own keyless reads normal noise, at any count", () => {
    for (const count of [0, 3]) {
      expect(
        ledgerVerdict(
          "keyless-admin-ui",
          counts({ keyless_admin_ui_24h: count, keyless_admin_ui: count })
        )
      ).toEqual({ kind: "neutral", label: "정상 소음" })
    }
  })

  it.each(["read-access", "keyed", "unobserved", "audit-total"] as const)(
    "%s is context, never a finding",
    (row) => {
      const busy = counts({
        read_access_24h: 9,
        keyed_24h: 9,
        unobserved_24h: 9,
        total: 9,
      })
      expect(ledgerVerdict(row, busy)).toEqual({
        kind: "neutral",
        label: "참고",
      })
    }
  )

  it("does not let a recent figure of one row decide another", () => {
    const keylessOnly = counts({ keyless_24h: 2 })
    expect(ledgerVerdict("keyless", keylessOnly).kind).toBe("risk")
    expect(ledgerVerdict("denied", keylessOnly).kind).toBe("ok")
    expect(ledgerVerdict("decrypt-failures", keylessOnly).kind).toBe("ok")
  })
})
