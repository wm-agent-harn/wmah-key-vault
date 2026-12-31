import { describe, expect, it } from "vitest"

import { keylessKind } from "@/components/audit-table"
import {
  formatClock,
  formatReadStamp,
  formatSpan,
  formatTimestamp,
  instantOfWallClock,
  isOwnSecretPath,
  isOwnSecretService,
  isRollback,
  rotationAgeDays,
  rotationAgeWarn,
  versionState,
  wallClockOf,
} from "@/lib/format"
import { ROTATION_AGE_WARN_DAYS } from "@/lib/constants"
import { isPaletteShortcut } from "@/lib/palette-shortcut"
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

// Instants written with KST's offset. The suite runs in whatever zone the host is in; the
// screen shows KST in every one of them.
const kst = (wallClock: string) => Date.parse(`${wallClock}+09:00`)

describe("formatClock", () => {
  it("is the KST time of day, 24-hour, to the second", () => {
    expect(formatClock(kst("2026-12-03T09:04:07"))).toBe("09:04:07")
    expect(formatClock(kst("2026-12-03T21:30:00"))).toBe("21:30:00")
    expect(formatClock(Date.parse("2026-12-03T15:00:00Z"))).toBe("00:00:00")
  })
})

describe("formatTimestamp", () => {
  it("is the date and time in KST", () => {
    expect(formatTimestamp("2026-12-02T15:30:00Z")).toBe(
      "2026. 12. 03. 00:30:00"
    )
    expect(formatTimestamp("2026-12-03T09:14:27+09:00")).toBe(
      "2026. 12. 03. 09:14:27"
    )
  })

  it("keeps what it cannot read, and shows none as a dash", () => {
    expect(formatTimestamp("not a time")).toBe("not a time")
    expect(formatTimestamp(null)).toBe("—")
  })

  it("shows KST midnight as 00, never 24", () => {
    expect(formatTimestamp("2026-12-03T15:00:00Z")).toBe(
      "2026. 12. 04. 00:00:00"
    )
  })
})

describe("formatSpan", () => {
  it("dates the year once and a bound's seconds only where it has some", () => {
    // Both on the minute, in one year: the right side has no year and no seconds.
    expect(
      formatSpan("2026-12-18T18:04:00.000Z", "2026-12-25T18:04:00.000Z")
    ).toBe("2026.12.19 03:04 – 12.26 03:04")
    // Across a year: the right side carries its own.
    expect(
      formatSpan("2026-12-30T15:00:00.000Z", "2027-01-01T15:00:00.000Z")
    ).toBe("2026.12.31 00:00 – 2027.01.02 00:00")
    // Across a year in KST alone: the end is KST's 1 January, still 31 December in UTC.
    expect(
      formatSpan("2026-12-30T15:00:00.000Z", "2026-12-31T15:00:00.000Z")
    ).toBe("2026.12.31 00:00 – 2027.01.01 00:00")
    // One bound with seconds: that bound alone shows them, whichever it is.
    expect(
      formatSpan("2026-12-04T10:00:07.000Z", "2026-12-05T10:00:00.000Z")
    ).toBe("2026.12.04 19:00:07 – 12.05 19:00")
    expect(
      formatSpan("2026-12-04T10:00:00.000Z", "2026-12-05T10:00:07.000Z")
    ).toBe("2026.12.04 19:00 – 12.05 19:00:07")
    // No start: the end is dated in full.
    expect(formatSpan(null, "2026-12-05T10:00:00.000Z")).toBe(
      "처음 – 2026.12.05 19:00"
    )
  })
})

describe("wall clocks in KST", () => {
  it("are what an instant shows in KST", () => {
    expect(wallClockOf(Date.parse("2026-12-31T15:00:00Z"))).toEqual({
      year: 2027,
      month: 1,
      day: 1,
      hour: 0,
      minute: 0,
      second: 0,
    })
  })

  it("name the instant back", () => {
    for (const iso of [
      "2026-12-05T10:00:00.000Z",
      "2026-01-31T23:59:30.000Z",
      "2026-07-01T00:00:00.000Z",
    ]) {
      expect(instantOfWallClock(wallClockOf(Date.parse(iso)))).toBe(
        Date.parse(iso)
      )
    }
  })

  it("name no instant for a day or hour that does not exist", () => {
    const valid = wallClockOf(kst("2026-02-28T10:00:00"))
    expect(instantOfWallClock({ ...valid, day: 30 })).toBeNaN()
    expect(instantOfWallClock({ ...valid, month: 13 })).toBeNaN()
    expect(instantOfWallClock({ ...valid, hour: 24 })).toBeNaN()
  })
})

describe("formatReadStamp", () => {
  it("is the time alone on the day of the read", () => {
    expect(
      formatReadStamp(kst("2026-12-03T09:04:07"), kst("2026-12-03T23:59:59"))
    ).toBe("09:04:07")
    expect(
      formatReadStamp(kst("2026-12-04T00:00:01"), kst("2026-12-04T00:00:02"))
    ).toBe("00:00:01")
  })

  it("adds the date once the day of the read is over", () => {
    // Read at 23:59:59, shown two seconds later — across midnight.
    expect(
      formatReadStamp(kst("2026-12-03T23:59:59"), kst("2026-12-04T00:00:01"))
    ).toBe("2026. 12. 03. 23:59:59")
    // Read the previous day, less than 24 hours before.
    expect(
      formatReadStamp(kst("2026-12-03T09:04:07"), kst("2026-12-04T08:00:00"))
    ).toBe("2026. 12. 03. 09:04:07")
  })

  it("dates a previous day's read exactly as formatTimestamp does", () => {
    for (const wallClock of [
      "2026-12-03T00:00:00",
      "2026-12-03T09:04:07",
      "2026-12-03T23:59:59",
    ]) {
      const readAt = kst(wallClock)
      expect(formatReadStamp(readAt, kst("2026-12-04T12:00:00"))).toBe(
        formatTimestamp(new Date(readAt).toISOString())
      )
    }
    expect(
      formatReadStamp(kst("2026-12-03T00:00:00"), kst("2026-12-04T12:00:00"))
    ).toBe("2026. 12. 03. 00:00:00")
  })

  it("adds the date across a year boundary", () => {
    expect(
      formatReadStamp(kst("2026-12-31T23:30:00"), kst("2027-01-01T00:10:00"))
    ).toBe("2026. 12. 31. 23:30:00")
  })

  it("judges the day in KST, not in UTC", () => {
    // Same KST day (12-03), different UTC days (12-02 and 12-03).
    expect(
      formatReadStamp(kst("2026-12-03T00:30:00"), kst("2026-12-03T10:00:00"))
    ).toBe("00:30:00")
    // Different KST days (12-02 and 12-03), the same UTC day (12-02).
    expect(
      formatReadStamp(kst("2026-12-02T23:30:00"), kst("2026-12-03T08:00:00"))
    ).toBe("2026. 12. 02. 23:30:00")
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
