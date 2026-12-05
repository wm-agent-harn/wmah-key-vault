import { describe, expect, it } from "vitest"

import { keylessKind } from "@/components/audit-table"
import { isPaletteShortcut } from "@/components/command-palette"
import {
  formatClock,
  formatReadStamp,
  isOwnSecretPath,
  isOwnSecretService,
  isRollback,
  timeHeadLabel,
  timeZoneLabel,
} from "@/lib/format"
import { createQueryClient } from "@/lib/query"

describe("own secrets", () => {
  it("are the paths under the admin app's service segment", () => {
    expect(
      isOwnSecretPath("prod/wmah-vault-admin/WMAH_VAULT_ADMIN_OPERATORS")
    ).toBe(true)
    expect(isOwnSecretPath("prod/wmah-data/DATABASE_URL")).toBe(false)
    expect(isOwnSecretPath("wmah-vault-admin/x/y")).toBe(false)
    expect(isOwnSecretPath(null)).toBe(false)
    expect(isOwnSecretService(" wmah-vault-admin ")).toBe(true)
  })
})

describe("isRollback", () => {
  const versions = [
    { version: "v1", created_at: "2026-10-01T00:00:00+00:00" },
    { version: "v2", created_at: "2026-10-02T00:00:00+00:00" },
    { version: "v3", created_at: "2026-10-03T00:00:00+00:00" },
  ]

  it("is a version older than the active one", () => {
    expect(isRollback(versions, "v2", "v1")).toBe(true)
    expect(isRollback(versions, "v2", "v3")).toBe(false)
    expect(isRollback(versions, null, "v1")).toBe(false)
  })
})

describe("keylessKind", () => {
  it("separates this app's keyless reads from everyone else's", () => {
    expect(keylessKind({ can_decrypt: false, provenance: null })).toBe(
      "keyless"
    )
    expect(
      keylessKind({ can_decrypt: false, provenance: "batch_bootstrap" })
    ).toBe("keyless")
    expect(keylessKind({ can_decrypt: false, provenance: "admin_ui" })).toBe(
      "keyless-admin"
    )
    expect(keylessKind({ can_decrypt: true, provenance: null })).toBeNull()
    expect(keylessKind({ can_decrypt: null, provenance: null })).toBeNull()
  })
})

describe("isPaletteShortcut", () => {
  const key = {
    key: "k",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
  }

  it("is ⌘K or Ctrl+K and nothing else", () => {
    expect(isPaletteShortcut({ ...key, metaKey: true })).toBe(true)
    expect(isPaletteShortcut({ ...key, ctrlKey: true })).toBe(true)
    expect(isPaletteShortcut({ ...key, key: "K", ctrlKey: true })).toBe(true)
    expect(isPaletteShortcut(key)).toBe(false)
    expect(isPaletteShortcut({ ...key, ctrlKey: true, shiftKey: true })).toBe(
      false
    )
    expect(isPaletteShortcut({ ...key, key: "j", metaKey: true })).toBe(false)
  })
})

describe("createQueryClient", () => {
  it("never re-reads on its own", () => {
    const queries = createQueryClient().getDefaultOptions().queries
    expect(queries?.refetchOnWindowFocus).toBe(false)
    expect(queries?.refetchOnReconnect).toBe(false)
    expect(queries?.refetchInterval).toBe(false)
    expect(queries?.retry).toBe(false)
  })
})

describe("formatClock", () => {
  it("is the browser-local time of day, 24-hour, to the second", () => {
    const at = new Date(2026, 11, 3, 9, 4, 7).getTime()
    expect(formatClock(at)).toBe("09:04:07")
    const evening = new Date(2026, 11, 3, 21, 30, 0).getTime()
    expect(formatClock(evening)).toBe("21:30:00")
  })
})

describe("formatReadStamp", () => {
  // Browser-local instants: the day boundary is the local midnight.
  const at = (day: number, hour: number, minute: number, second: number) =>
    new Date(2026, 11, day, hour, minute, second).getTime()

  it("is the time alone on the day of the read", () => {
    expect(formatReadStamp(at(3, 9, 4, 7), at(3, 23, 59, 59))).toBe("09:04:07")
    expect(formatReadStamp(at(4, 0, 0, 1), at(4, 0, 0, 2))).toBe("00:00:01")
  })

  it("adds the date once the day of the read is over", () => {
    // Read at 23:59:59, shown two seconds later — across midnight.
    expect(formatReadStamp(at(3, 23, 59, 59), at(4, 0, 0, 1))).toBe(
      "2026. 12. 03. 23:59:59"
    )
    // Read the previous day, less than 24 hours before.
    expect(formatReadStamp(at(3, 9, 4, 7), at(4, 8, 0, 0))).toBe(
      "2026. 12. 03. 09:04:07"
    )
  })

  it("adds the date across a year boundary", () => {
    const read = new Date(2026, 11, 31, 23, 30, 0).getTime()
    const now = new Date(2027, 0, 1, 0, 10, 0).getTime()
    expect(formatReadStamp(read, now)).toBe("2026. 12. 31. 23:30:00")
  })
})

describe("timeZoneLabel", () => {
  const at = new Date("2026-12-03T00:00:00Z")

  it("names a given zone as the screen shows it", () => {
    expect(timeZoneLabel(at, "UTC")).toBe("UTC")
    expect(timeZoneLabel(at, "Asia/Seoul")).toBe("GMT+9")
  })

  it("names the offset in force at the instant", () => {
    expect(
      timeZoneLabel(new Date("2026-07-01T00:00:00Z"), "America/New_York")
    ).toBe("GMT-4")
    expect(
      timeZoneLabel(new Date("2026-01-01T00:00:00Z"), "America/New_York")
    ).toBe("GMT-5")
  })
})

describe("timeHeadLabel", () => {
  it("labels a column by its newest instant", () => {
    // Winter, then summer: the column is labelled with the summer offset.
    const instants = [
      "2026-01-01T00:00:00Z",
      null,
      "2026-07-01T00:00:00Z",
      "2026-03-01T00:00:00Z",
    ]
    expect(timeHeadLabel(instants, "America/New_York")).toBe("GMT-4")
    expect(timeHeadLabel(instants.slice(0, 2), "America/New_York")).toBe(
      "GMT-5"
    )
  })

  it("skips empty and unreadable times", () => {
    expect(timeHeadLabel([null, "not a time"], "UTC")).toBe("UTC")
    expect(timeHeadLabel([], "Asia/Seoul")).toBe("GMT+9")
  })
})
