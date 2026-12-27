import type { Page } from "@playwright/test"

import {
  DISPLAY_TIME_ZONE,
  DISPLAY_TIME_ZONE_LABEL,
} from "../src/lib/constants.ts"

// Every Intl use of the e2e specs, in one place (eslint refuses one in a spec). These are
// the specs' own oracle for "KST whatever the browser's zone": built here from Intl, never
// from src/lib/format.ts — the code under test.

// A zone other than KST for the browser, so a browser-local time would show.
export const NON_KST_ZONE = "America/New_York"

// 직접 지정's two fields, by their names on screen: KST wall clocks, the end left out.
export const CUSTOM_SINCE_LABEL = `시작 (${DISPLAY_TIME_ZONE_LABEL})`
export const CUSTOM_UNTIL_LABEL = `끝 (${DISPLAY_TIME_ZONE_LABEL}, 미포함)`

const TIMESTAMP = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZone: DISPLAY_TIME_ZONE,
})

const CLOCK = new Intl.DateTimeFormat("ko-KR", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZone: DISPLAY_TIME_ZONE,
})

// Each field of an instant's KST wall clock, two digits but the year.
const PARTS = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZone: DISPLAY_TIME_ZONE,
})

// `sv-SE` prints `2026-12-03 09:14`, a datetime-local value once the space is a `T`.
const INPUT_VALUE = new Intl.DateTimeFormat("sv-SE", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: DISPLAY_TIME_ZONE,
})

/** `2026. 12. 03. 09:14:27` — the instant as the screen dates it, in KST. */
export function kstTimestamp(at: Date | string | number): string {
  return TIMESTAMP.format(new Date(at))
}

/** `2026.12.19 03:04 – 12.26 03:04` — a window's bounds as the screen states them, in KST:
 * the year on the left, on the right only when it is another, seconds on a bound only when
 * it has some. */
export function kstSpan(since: string, until: string): string {
  const [from, to] = [since, until].map((at) =>
    Object.fromEntries(
      PARTS.formatToParts(new Date(at)).map((part) => [part.type, part.value])
    )
  )
  const stamp = (at: Record<string, string>, year: boolean) =>
    `${year ? `${at.year}.` : ""}${at.month}.${at.day} ${at.hour}:${at.minute}` +
    (at.second === "00" ? "" : `:${at.second}`)
  return `${stamp(from, true)} – ${stamp(to, to.year !== from.year)}`
}

/** `09:14:27` — the instant's KST time of day. */
export function kstClock(at: Date | string | number): string {
  return CLOCK.format(new Date(at))
}

/** `2026-12-03T09:14` — the instant as a datetime-local value: its KST wall clock, to
 * the minute. */
export function kstInputValue(epochMs: number): string {
  return INPUT_VALUE.format(epochMs).replace(" ", "T")
}

/** The zone the page's browser runs in. */
export async function browserTimeZone(page: Page): Promise<string> {
  return await page.evaluate(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone
  )
}
