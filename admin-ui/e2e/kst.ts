import type { Page } from "@playwright/test"

import { DISPLAY_TIME_ZONE } from "../src/lib/constants.ts"

// Every Intl use of the e2e specs, in one place (eslint refuses one in a spec). These are
// the specs' own oracle for "KST whatever the browser's zone": built here from Intl, never
// from src/lib/format.ts — the code under test.

// A zone other than KST for the browser, so a browser-local time would show.
export const NON_KST_ZONE = "America/New_York"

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
