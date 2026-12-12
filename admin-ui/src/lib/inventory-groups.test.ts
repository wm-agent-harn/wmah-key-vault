import { describe, expect, it } from "vitest"

import type { SecretView } from "@/lib/api-types"
import {
  groupInventory,
  groupKeyOf,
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
