// The inventory's groups (#1): every path under its env and service, the first two
// segments. Pure, so the order rules (#18, #19) are checked without a browser.

import type { AuditPathSeries, SecretView } from "@/lib/api-types"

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

/** One row's 7일 활동: its reads and its changes in each bucket of the series. */
export type Activity = { reads: number[]; changes: number[] }

export type InventoryActivity = {
  paths: Map<string, Activity>
  groups: Map<string, Activity>
  // Each level's one scale (#13): its largest bucket of reads, at least 1.
  pathMax: number
  groupMax: number
}

/** The largest bucket of reads among `rows`, at least 1 (a level without reads). */
export function levelMax(rows: Iterable<Activity>): number {
  let most = 1
  for (const row of rows) most = Math.max(most, ...row.reads)
  return most
}

/**
 * The path series joined to the inventory's groups (#24): a path the series does not list
 * had no counted event in the window, so its buckets are zeros; a path the inventory does
 * not hold is left out; a group sums its own paths, bucket by bucket. Each level shares one
 * scale over all its rows, closed groups' included (#13).
 */
export function inventoryActivity(
  groups: InventoryGroup[],
  series: AuditPathSeries
): InventoryActivity {
  const listed = new Map(series.paths.map((row) => [row.secret_path, row]))
  const zeros = () => new Array<number>(series.bucket_count).fill(0)
  const paths = new Map<string, Activity>()
  const sums = new Map<string, Activity>()
  for (const group of groups) {
    const sum = { reads: zeros(), changes: zeros() }
    for (const secret of group.secrets) {
      const row = listed.get(secret.path)
      const own =
        row === undefined
          ? { reads: zeros(), changes: zeros() }
          : { reads: row.reads, changes: row.changes }
      paths.set(secret.path, own)
      own.reads.forEach((count, bucket) => (sum.reads[bucket] += count))
      own.changes.forEach((count, bucket) => (sum.changes[bucket] += count))
    }
    sums.set(group.key, sum)
  }
  return {
    paths,
    groups: sums,
    pathMax: levelMax(paths.values()),
    groupMax: levelMax(sums.values()),
  }
}
