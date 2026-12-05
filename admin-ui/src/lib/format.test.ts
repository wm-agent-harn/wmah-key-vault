import { describe, expect, it } from "vitest"

import { keylessKind } from "@/components/audit-table"
import { isPaletteShortcut } from "@/components/command-palette"
import {
  formatClock,
  formatReadStamp,
  isOwnSecretPath,
  isOwnSecretService,
  isRollback,
  rotationAgeDays,
  rotationAgeWarn,
  timeHeadLabel,
  timeZoneLabel,
  versionState,
} from "@/lib/format"
import { ROTATION_AGE_WARN_DAYS } from "@/lib/constants"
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

describe("versionState", () => {
  const at = (day: number, hour = 0) =>
    `2026-10-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00+00:00`
  // v1, v2, v3 activated in turn (v3 is active), v4 written and never activated.
  const versions = [
    { version: "v1", created_at: at(1), activated_at: at(1, 1) },
    { version: "v2", created_at: at(2), activated_at: at(2, 1) },
    { version: "v3", created_at: at(3), activated_at: at(3, 1) },
    { version: "v4", created_at: at(4), activated_at: null },
  ]
  const states = (list: typeof versions, active: string | null) =>
    list.map((item) => versionState(list, active, item.version))

  it("names the active, the one active before it, the unused and the replaced", () => {
    expect(states(versions, "v3")).toEqual([
      "past",
      "previous",
      "active",
      "pending",
    ])
  })

  it("takes the version activated last, not the one created last, as previous", () => {
    // A rollback to v1 after v3: v1 is active, v3 (activated last before it) is previous.
    const rolledBack = versions.map((item) =>
      item.version === "v1" ? { ...item, activated_at: at(5) } : item
    )
    expect(states(rolledBack, "v1")).toEqual([
      "active",
      "past",
      "previous",
      "pending",
    ])
  })

  it("breaks an activated_at tie by the later created_at, then the later name", () => {
    const tied = [
      { version: "a", created_at: at(1), activated_at: at(9) },
      { version: "b", created_at: at(2), activated_at: at(9) },
      { version: "c", created_at: at(3), activated_at: at(10) },
    ]
    expect(states(tied, "c")).toEqual(["past", "previous", "active"])
    const sameCreated = [
      { version: "a", created_at: at(1), activated_at: at(9) },
      { version: "b", created_at: at(1), activated_at: at(9) },
    ]
    expect(states(sameCreated, null)).toEqual(["past", "previous"])
  })

  it("compares instants, not strings, across offsets", () => {
    const zoned = [
      // 2026-10-01T09:00Z, written in +09:00 — later than 05:00Z.
      {
        version: "x",
        created_at: at(1),
        activated_at: "2026-10-01T18:00:00+09:00",
      },
      { version: "y", created_at: at(1), activated_at: "2026-10-01T05:00:00Z" },
    ]
    expect(states(zoned, null)).toEqual(["previous", "past"])
  })

  it("with the path off, the version activated last is previous", () => {
    expect(states(versions, null)).toEqual([
      "past",
      "past",
      "previous",
      "pending",
    ])
  })

  it("handles a single version", () => {
    const [only] = versions
    expect(states([only], "v1")).toEqual(["active"])
    expect(states([only], null)).toEqual(["previous"])
    expect(states([{ ...only, activated_at: null }], null)).toEqual(["pending"])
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

describe("rotationAgeDays", () => {
  const activated = "2026-09-01T12:00:00Z"
  const at = (days: number, ms = 0) =>
    Date.parse(activated) + days * 86_400_000 + ms

  it("counts whole days from the activation to the read", () => {
    expect(rotationAgeDays(activated, at(0))).toBe(0)
    expect(rotationAgeDays(activated, at(1, -1))).toBe(0)
    expect(rotationAgeDays(activated, at(1))).toBe(1)
    expect(rotationAgeDays(activated, at(91, 3_600_000))).toBe(91)
  })

  it("never goes below zero when the read is before the activation", () => {
    expect(rotationAgeDays(activated, at(-3))).toBe(0)
  })

  it("is null with no activation", () => {
    expect(rotationAgeDays(null, at(5))).toBeNull()
  })
})

describe("rotationAgeWarn", () => {
  it("warns only past ROTATION_AGE_WARN_DAYS whole days", () => {
    expect(ROTATION_AGE_WARN_DAYS).toBe(90)
    expect(rotationAgeWarn(89)).toBe(false)
    expect(rotationAgeWarn(90)).toBe(false)
    expect(rotationAgeWarn(91)).toBe(true)
    expect(rotationAgeWarn(null)).toBe(false)
  })
})
