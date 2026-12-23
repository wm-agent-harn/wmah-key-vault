import { describe, expect, it } from "vitest"

import type { SecretView, VersionView } from "@/lib/api-types"
import { ROTATION_AGE_WARN_DAYS } from "@/lib/constants"
import { formatTimestamp } from "@/lib/format"
import type { Activity } from "@/lib/inventory-groups"
import { inventorySizer, widthShape } from "@/lib/inventory-sizer"

const MS_PER_DAY = 86_400_000
// The read the table shows; activations are placed whole days before it.
const READ_AT = Date.parse("2026-12-20T00:00:00Z")

function daysAgo(days: number): string {
  return new Date(READ_AT - days * MS_PER_DAY).toISOString()
}

function secret(path: string, fields: Partial<SecretView> = {}): SecretView {
  const [env, service, secretName] = path.split("/")
  return {
    path,
    env,
    service,
    secret_name: secretName,
    own_secret: false,
    active_version: "rv_1",
    activated_at: daysAgo(0),
    activated_by: "alice",
    key_id: null,
    versions: [],
    ...fields,
  }
}

function versions(count: number): VersionView[] {
  return Array.from({ length: count }, (_, index) => ({
    version: `rv_${index}`,
    key_id: "k1",
    created_at: daysAgo(0),
    activated_at: null,
    activated_by: null,
    is_active: false,
  }))
}

function drawn(reads: number, changes: number): Activity {
  return { reads: [reads], changes: [changes] }
}

describe("widthShape", () => {
  it("keeps the length, the punctuation and where a run of letters and digits starts or ends with a digit", () => {
    expect(widthShape("e2e-mjk3h2ab/wmah-cache/TOKEN_12")).toBe(
      "aaa-aaaaaaaa/aaaa-aaaaa/aaaaa_00"
    )
    expect(widthShape("rv_1734567890")).toBe("aa_0aaaaaaaa0")
    expect(widthShape("dev/9lives/KEY9")).toBe("aaa/0aaaaa/aaa0")
  })

  it("draws paths of one shape as one", () => {
    expect(widthShape("dev/svc-a/KEY_1")).toBe(widthShape("prd/api-z/TOK_7"))
  })

  it("tells apart what Chromium wraps differently: '-' before a letter, before a digit", () => {
    // a-b may wrap after the '-', _-1 may not: a minus sign.
    expect(widthShape("x/a-b")).not.toBe(widthShape("x/a-1"))
    expect(widthShape("x/_-1")).toBe("a/_-0")
  })

  it("leaves a text with a space or beyond ASCII as it is", () => {
    for (const text of ["dev/서비스/KEY", "dev/my svc/KEY", "dev/café/KEY"])
      expect(widthShape(text)).toBe(text)
  })
})

describe("inventorySizer", () => {
  const sizer = (
    secrets: SecretView[],
    activity: ReadonlyMap<string, Activity> | undefined = undefined,
    failed = false
  ) => inventorySizer(secrets, activity, failed, READ_AT)

  it("keeps one path line per shape, and every path beyond ASCII as it is", () => {
    const secrets = [
      secret("dev/svc-a/KEY_1"),
      secret("prd/api-z/TOK_7"),
      secret("dev/svc-a/KEY_10"),
      secret("dev/서비스/KEY"),
      secret("dev/서비스/KEY2"),
    ]
    expect(sizer(secrets).paths).toEqual([
      "aaa/aaa-a/aaa_0",
      "aaa/aaa-a/aaa_00",
      "dev/서비스/KEY",
      "dev/서비스/KEY2",
    ])
  })

  it("keeps one status line per active badge and own-secret badge, whatever the version's ID", () => {
    // The badge draws no ID: a short one and the vault's own 25 characters share a line.
    const secrets = [
      secret("e/s/A", { active_version: "rv_1" }),
      secret("e/s/B", { active_version: "rv_20261223T203738269428Z" }),
      secret("e/s/C", { active_version: null }),
      secret("e/s/D", { active_version: null }),
      secret("e/s/E", { active_version: "rv_3", own_secret: true }),
      secret("e/s/F", {
        active_version: "rv_20261223T203738269428Z",
        own_secret: true,
      }),
      secret("e/s/G", { active_version: null, own_secret: true }),
    ]
    expect(sizer(secrets).statuses).toEqual([
      { activeVersion: "rv_1", ownSecret: false },
      { activeVersion: null, ownSecret: false },
      { activeVersion: "rv_3", ownSecret: true },
      { activeVersion: null, ownSecret: true },
    ])
  })

  it("keeps one 7일 활동 line per count of digits, and a read-less path's line apart", () => {
    const secrets = ["A", "B", "C", "D", "E", "F"].map((name) =>
      secret(`e/s/${name}`)
    )
    const activity = new Map<string, Activity>([
      ["e/s/A", drawn(0, 0)],
      ["e/s/B", drawn(0, 3)],
      ["e/s/C", drawn(1, 0)],
      ["e/s/D", drawn(7, 2)],
      ["e/s/E", drawn(12, 0)],
      ["e/s/F", { reads: [40, 2], changes: [0, 1] }],
    ])
    expect(sizer(secrets, activity).activity).toEqual([
      // 「7일 읽힘 없음」 beside it.
      { kind: "drawn", activity: drawn(0, 0) },
      { kind: "drawn", activity: drawn(1, 0) },
      { kind: "drawn", activity: drawn(12, 0) },
    ])
  })

  it("has one 7일 활동 line while the series is read, and one once it failed", () => {
    const secrets = [secret("e/s/A"), secret("e/s/B")]
    expect(sizer(secrets).activity).toEqual([{ kind: "pending" }])
    const activity = new Map([["e/s/A", drawn(1, 1)]])
    expect(sizer(secrets, activity, true).activity).toEqual([
      { kind: "failed" },
    ])
  })

  it("keeps one version count per count of digits", () => {
    const secrets = [3, 7, 10, 99, 100].map((count, index) =>
      secret(`e/s/${index}`, { versions: versions(count) })
    )
    expect(sizer(secrets).versionCounts).toEqual([3, 10, 100])
  })

  it("keeps every distinct stamp and name, the stamp of a path never activated too", () => {
    const secrets = [
      secret("e/s/A", { activated_at: daysAgo(1), activated_by: "alice" }),
      secret("e/s/B", { activated_at: daysAgo(1), activated_by: "bob" }),
      secret("e/s/C", { activated_at: daysAgo(2), activated_by: "alice" }),
      secret("e/s/D", {
        active_version: null,
        activated_at: null,
        activated_by: null,
      }),
    ]
    const { activatedAt, activatedBy } = sizer(secrets)
    expect(activatedAt).toEqual([
      formatTimestamp(daysAgo(1)),
      formatTimestamp(daysAgo(2)),
      "—",
    ])
    expect(activatedBy).toEqual(["alice", "bob"])
  })

  it("keeps one age per count of digits and warning, and the age of a path never activated", () => {
    const secrets = [
      0,
      5,
      12,
      ROTATION_AGE_WARN_DAYS,
      ROTATION_AGE_WARN_DAYS + 1,
      ROTATION_AGE_WARN_DAYS + 2,
      null,
    ].map((days, index) =>
      secret(`e/s/${index}`, {
        activated_at: days === null ? null : daysAgo(days),
      })
    )
    expect(sizer(secrets).ages).toEqual([
      0,
      12,
      ROTATION_AGE_WARN_DAYS + 1,
      null,
    ])
  })

  it("has no line in any column for an empty inventory", () => {
    expect(sizer([])).toEqual({
      paths: [],
      statuses: [],
      activity: [],
      versionCounts: [],
      activatedAt: [],
      activatedBy: [],
      ages: [],
    })
  })
})
