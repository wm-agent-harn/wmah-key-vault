// The inventory's column sizer (views/inventory.tsx): a row never shown whose every cell
// holds, one per line, an example of each width a path row's cell in that column can take,
// taken from every path in the inventory, drawn or not. A cell's narrowest and widest are
// then those of the path rows' cells, so the columns are as wide as with every path row
// drawn, and drawing a group's rows when it is first opened moves none (#116). Two values
// share a line when they are drawn at one width: pure, so which line stands for which value
// is checked without a browser.

import type { SecretView } from "@/lib/api-types"
import { formatTimestamp, rotationAgeDays, rotationAgeWarn } from "@/lib/format"
import type { Activity } from "@/lib/inventory-groups"

// Printable ASCII without the space: one advance each in the monospace face (font-mono).
// A space is left out, as white-space collapses a run of them into one.
const PRINTABLE_ASCII = /^[!-~]*$/
const ALPHANUMERIC_RUN = /[0-9A-Za-z]+/g
const DIGIT = /[0-9]/

/**
 * A string drawn as wide as `text` in the monospace face, with its soft wrap opportunities
 * in the same places, so one line stands for every text of its shape. Chromium wraps
 * printable ASCII only after `-` and `?` and before an opening bracket, never next to a
 * letter or a digit otherwise, and between `-` and a digit only after a letter or a digit
 * (Blink's character_property_data_generator.cc FillAscii and text_break_iterator.cc
 * ShouldBreakFast). So a run of letters and digits keeps its length and whether its first
 * and its last character is a digit, and every other character stays as it is. A text
 * with a space or any character beyond ASCII, which a vault path may hold, stands for
 * itself.
 */
export function widthShape(text: string): string {
  if (!PRINTABLE_ASCII.test(text)) return text
  return text.replace(ALPHANUMERIC_RUN, (run) =>
    [...run]
      .map((character, index) =>
        (index === 0 || index === run.length - 1) && DIGIT.test(character)
          ? "0"
          : "a"
      )
      .join("")
  )
}

/** A 7일 활동 line, in the series' state: its read failed, is still made, or is drawn. */
export type SizerActivity =
  | { kind: "failed" }
  | { kind: "pending" }
  | { kind: "drawn"; activity: Activity }

/** The lines of each column's sizer cell, in the table's column order. */
export type InventorySizer = {
  // 경로: what PathText draws.
  paths: string[]
  // 상태: the active badge, drawn without the version's ID, and the own-secret badge beside
  // it in the same wrapping line.
  statuses: { activeVersion: string | null; ownSecret: boolean }[]
  activity: SizerActivity[]
  versionCounts: number[]
  // 활성화 시각: the stamps as formatTimestamp writes them, and who activated, a line each.
  activatedAt: string[]
  activatedBy: string[]
  // 활성 후 경과일, as RotationAge draws it.
  ages: (number | null)[]
}

/** The first of `items` for each key, in order. */
function oneOfEach<T>(items: readonly T[], key: (item: T) => string): T[] {
  const kept = new Map<string, T>()
  for (const item of items) {
    const name = key(item)
    if (!kept.has(name)) kept.set(name, item)
  }
  return [...kept.values()]
}

// With tabular-nums, every digit has one advance: a count is as wide as its digits are many.
function digits(count: number): number {
  return String(count).length
}

function total(counts: readonly number[]): number {
  return counts.reduce((sum, count) => sum + count, 0)
}

/**
 * The sizer's lines for `secrets`, every path of the inventory: `activity` is the series
 * joined to them (undefined while it is read), `failed` whether that read failed, `readAt`
 * the read the table shows (rotationAgeDays). A line stands for every value drawn at its
 * width: a monospace text by its widthShape, a tabular count by its digits, and anything in
 * the proportional face — a stamp, a name — by its exact string.
 */
export function inventorySizer(
  secrets: readonly SecretView[],
  activity: ReadonlyMap<string, Activity> | undefined,
  failed: boolean,
  readAt: number
): InventorySizer {
  const activityLines: SizerActivity[] = failed
    ? [{ kind: "failed" }]
    : secrets.map((secret) => {
        const own = activity?.get(secret.path)
        return own === undefined
          ? { kind: "pending" }
          : { kind: "drawn", activity: own }
      })
  return {
    paths: [...new Set(secrets.map((secret) => widthShape(secret.path)))],
    // The badge is as wide for every active version (views/inventory.tsx draws no ID), so
    // only whether there is one, and the own-secret badge, set the line's width.
    statuses: oneOfEach(
      secrets.map((secret) => ({
        activeVersion: secret.active_version,
        ownSecret: secret.own_secret,
      })),
      (status) =>
        JSON.stringify([status.activeVersion !== null, status.ownSecret])
    ),
    // 「7일 읽힘 없음」 is drawn on a path with no read, so a 0 is a width of its own.
    activity: oneOfEach(activityLines, (line) => {
      if (line.kind !== "drawn") return line.kind
      const reads = total(line.activity.reads)
      return JSON.stringify([
        digits(reads),
        digits(total(line.activity.changes)),
        reads === 0,
      ])
    }),
    versionCounts: oneOfEach(
      secrets.map((secret) => secret.versions.length),
      (count) => String(digits(count))
    ),
    activatedAt: [
      ...new Set(secrets.map((secret) => formatTimestamp(secret.activated_at))),
    ],
    activatedBy: [
      ...new Set(
        secrets.flatMap((secret) =>
          secret.activated_by === null ? [] : [secret.activated_by]
        )
      ),
    ],
    // Past ROTATION_AGE_WARN_DAYS a status is drawn beside the count.
    ages: oneOfEach(
      secrets.map((secret) => rotationAgeDays(secret.activated_at, readAt)),
      (days) =>
        days === null
          ? "none"
          : JSON.stringify([digits(days), rotationAgeWarn(days)])
    ),
  }
}
