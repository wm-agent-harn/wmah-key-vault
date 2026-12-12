// The inventory's groups (#1): every path under its env and service, the first two
// segments. Pure, so the order rules (#18, #19) are checked without a browser.

import type { SecretView } from "@/lib/api-types"

// 활성 후 경과일's sort: none → descending (oldest activation first) → ascending.
export type AgeSort = "none" | "descending" | "ascending"

export type InventoryGroup = { key: string; secrets: SecretView[] }

// A path row's id is this prefix and the encoded path, so the group's aria-controls list,
// which whitespace separates, holds one id per row whatever a segment contains.
const PATH_ROW_ID_PREFIX = "inventory-path-"

export function groupKeyOf(
  secret: Pick<SecretView, "env" | "service">
): string {
  return `${secret.env}/${secret.service}`
}

export function pathRowId(path: string): string {
  return `${PATH_ROW_ID_PREFIX}${encodeURIComponent(path)}`
}

/** Negative when `a` comes first under `sort`: by the activation instant itself, no active
 * version last; 0 when they tie. */
function byActivation(
  a: SecretView,
  b: SecretView,
  sort: Exclude<AgeSort, "none">
): number {
  if (a.activated_at === null || b.activated_at === null) {
    return Number(a.activated_at === null) - Number(b.activated_at === null)
  }
  const older = sort === "descending" ? 1 : -1
  return older * (Date.parse(a.activated_at) - Date.parse(b.activated_at))
}

/** Sorted on the activation instant itself; paths with no active version always last. */
export function sortByAge(secrets: SecretView[], sort: AgeSort): SecretView[] {
  if (sort === "none") return secrets
  return [...secrets].sort((a, b) => byActivation(a, b, sort))
}

function byKey(a: InventoryGroup, b: InventoryGroup): number {
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
}

/**
 * The groups in `sort` order. Unsorted: by key, each group's paths in the inventory's
 * order (#19). Sorted by age: each group's paths by sortByAge, and the groups by their
 * first path — the most extreme under that sort — so a group whose paths have no active
 * version comes last; ties by key (#18).
 */
export function groupInventory(
  secrets: SecretView[],
  sort: AgeSort
): InventoryGroup[] {
  const members = new Map<string, SecretView[]>()
  for (const secret of secrets) {
    const key = groupKeyOf(secret)
    const group = members.get(key)
    if (group === undefined) members.set(key, [secret])
    else group.push(secret)
  }
  const groups = [...members].map(([key, paths]) => ({
    key,
    secrets: sortByAge(paths, sort),
  }))
  if (sort === "none") return groups.sort(byKey)
  return groups.sort(
    (a, b) => byActivation(a.secrets[0], b.secrets[0], sort) || byKey(a, b)
  )
}
