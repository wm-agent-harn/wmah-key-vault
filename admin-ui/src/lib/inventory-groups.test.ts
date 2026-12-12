import { describe, expect, it } from "vitest"

import type { AuditPathSeries, SecretView } from "@/lib/api-types"
import {
  groupInventory,
  groupKeyOf,
  inventoryActivity,
  levelMax,
  pathRowId,
  sortByAge,
  type AgeSort,
} from "@/lib/inventory-groups"

function secret(path: string, activatedAt: string | null = null): SecretView {
  const [env, service, secretName] = path.split("/")
  return {
    path,
    env,
    service,
    secret_name: secretName,
    own_secret: false,
    active_version: activatedAt === null ? null : "v1",
    activated_at: activatedAt,
    activated_by: null,
    key_id: null,
    versions: [],
  }
}

/** Each group as its key and its paths, in order. */
function shape(secrets: SecretView[], sort: AgeSort) {
  return groupInventory(secrets, sort).map((group) => [
    group.key,
    group.secrets.map((item) => item.path),
  ])
}

// Three groups, as charts.spec's sort test seeds them: G1 holds the two oldest activations
// and a path never activated, G2 the newest, G3 only a path never activated.
const FIRST = secret("e/g1/FIRST", "2026-12-01T00:00:00Z")
const SECOND = secret("e/g1/SECOND", "2026-12-02T00:00:00Z")
const NEVER = secret("e/g1/NEVER")
const THIRD = secret("e/g2/THIRD", "2026-12-03T00:00:00Z")
const NEVER_ONLY = secret("e/g3/NEVER_ONLY")
// In the inventory's order, which is not the groups' order.
const INVENTORY = [THIRD, NEVER, NEVER_ONLY, SECOND, FIRST]

describe("inventory groups", () => {
  it("keys a path by its env and service", () => {
    expect(groupKeyOf(FIRST)).toBe("e/g1")
    expect(groupKeyOf({ env: "prod", service: "wmah-llm-auth-gateway" })).toBe(
      "prod/wmah-llm-auth-gateway"
    )
  })

  it("unsorted, orders groups by key and keeps the inventory's order inside each", () => {
    expect(shape(INVENTORY, "none")).toEqual([
      ["e/g1", ["e/g1/NEVER", "e/g1/SECOND", "e/g1/FIRST"]],
      ["e/g2", ["e/g2/THIRD"]],
      ["e/g3", ["e/g3/NEVER_ONLY"]],
    ])
  })

  it("descending age: oldest activation first at both levels, nulls last", () => {
    expect(shape(INVENTORY, "descending")).toEqual([
      ["e/g1", ["e/g1/FIRST", "e/g1/SECOND", "e/g1/NEVER"]],
      ["e/g2", ["e/g2/THIRD"]],
      ["e/g3", ["e/g3/NEVER_ONLY"]],
    ])
  })

  it("ascending age: newest activation first at both levels, nulls still last", () => {
    expect(shape(INVENTORY, "ascending")).toEqual([
      ["e/g2", ["e/g2/THIRD"]],
      ["e/g1", ["e/g1/SECOND", "e/g1/FIRST", "e/g1/NEVER"]],
      ["e/g3", ["e/g3/NEVER_ONLY"]],
    ])
  })

  it("breaks a tie between groups by key, never-activated groups too", () => {
    const at = "2026-12-05T00:00:00Z"
    // The same instant written two ways, and two groups with no activation at all.
    const tied = [
      secret("e/b/X", at),
      secret("e/a/X", "2026-12-05T09:00:00+09:00"),
      secret("e/d/X"),
      secret("e/c/X"),
    ]
    for (const sort of ["descending", "ascending"] as const) {
      expect(shape(tied, sort).map(([key]) => key)).toEqual([
        "e/a",
        "e/b",
        "e/c",
        "e/d",
      ])
    }
  })

  it("sorts paths alone as the table did before groups", () => {
    expect(sortByAge(INVENTORY, "none")).toBe(INVENTORY)
    expect(sortByAge(INVENTORY, "descending").map((item) => item.path)).toEqual(
      [
        "e/g1/FIRST",
        "e/g1/SECOND",
        "e/g2/THIRD",
        "e/g1/NEVER",
        "e/g3/NEVER_ONLY",
      ]
    )
  })

  it("gives every path row an id without whitespace, one per path", () => {
    const paths = ["e/s/A B", "e/s/A\tB", "e/s/A%20B", "e/s/AB"]
    const ids = paths.map(pathRowId)
    for (const id of ids) expect(id).not.toMatch(/\s/)
    expect(new Set(ids).size).toBe(paths.length)
  })
})

describe("inventory activity", () => {
  // Four buckets: e/g1 holds FIRST (read) and NEVER (only changed); SECOND, THIRD and
  // NEVER_ONLY have no counted event, so the series does not list them; e/gone/X is in the
  // series but no longer in the inventory.
  const series: AuditPathSeries = {
    since: "2026-12-05T00:00:00.000Z",
    until: "2026-12-06T00:00:00.000Z",
    bucket_seconds: 21600,
    bucket_count: 4,
    latest_event_at: "2026-12-05T20:00:00.000Z",
    paths: [
      { secret_path: "e/g1/FIRST", reads: [4, 0, 1, 0], changes: [0, 1, 0, 0] },
      { secret_path: "e/g1/NEVER", reads: [0, 0, 0, 0], changes: [2, 0, 0, 1] },
      { secret_path: "e/gone/X", reads: [9, 9, 9, 9], changes: [9, 9, 9, 9] },
    ],
  }
  const activity = inventoryActivity(groupInventory(INVENTORY, "none"), series)

  it("gives a path the series does not list a zero in every bucket (#24)", () => {
    expect(activity.paths.get("e/g2/THIRD")).toEqual({
      reads: [0, 0, 0, 0],
      changes: [0, 0, 0, 0],
    })
    expect(activity.paths.get("e/g1/FIRST")?.reads).toEqual([4, 0, 1, 0])
  })

  it("leaves out a path the inventory does not hold", () => {
    expect([...activity.paths.keys()].sort()).toEqual(
      INVENTORY.map((item) => item.path).sort()
    )
    expect(activity.groups.has("e/gone")).toBe(false)
  })

  it("sums a group's own paths, bucket by bucket (#7)", () => {
    expect(activity.groups.get("e/g1")).toEqual({
      reads: [4, 0, 1, 0],
      changes: [2, 1, 0, 1],
    })
    expect(activity.groups.get("e/g3")).toEqual({
      reads: [0, 0, 0, 0],
      changes: [0, 0, 0, 0],
    })
  })

  it("shares one scale per level: its largest bucket of reads, at least 1 (#13)", () => {
    // The left-out path's 9 counts nowhere.
    expect(activity.pathMax).toBe(4)
    expect(activity.groupMax).toBe(4)
    const two = inventoryActivity([{ key: "e/g1", secrets: [FIRST, SECOND] }], {
      ...series,
      paths: [
        { secret_path: FIRST.path, reads: [3, 0, 0, 0], changes: [0, 0, 0, 0] },
        {
          secret_path: SECOND.path,
          reads: [2, 1, 0, 0],
          changes: [0, 0, 0, 0],
        },
      ],
    })
    expect(two.pathMax).toBe(3)
    expect(two.groupMax).toBe(5)
    expect(levelMax([])).toBe(1)
    expect(levelMax([{ reads: [0, 0], changes: [7, 0] }])).toBe(1)
  })
})
