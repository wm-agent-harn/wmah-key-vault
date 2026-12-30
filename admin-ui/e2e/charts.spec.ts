import type { Page, Request } from "@playwright/test"

import type { AuditLimits } from "../src/lib/api-types.ts"
import {
  ACCESS_RETENTION_DAYS,
  ADMIN_PROVENANCE,
  AUDIT_BUCKETS_PATH,
  AUDIT_PAGE_SIZE,
  AUDIT_PATH,
  AUDIT_PRESETS,
  DISPLAY_TIME_ZONE_LABEL,
  DISPLAY_TIME_ZONE_TAG,
  LEDGER_SERIES_PRESET,
  ROTATION_AGE_WARN_DAYS,
  SESSION_PATH,
} from "../src/lib/constants.ts"
import { expectAccessible } from "./accessibility.ts"
import {
  apiSignIn,
  apiWrite,
  expandAllGroups,
  expandGroupOf,
  expect,
  holdReads,
  pathIn,
  pgExec,
  pgRows,
  settle,
  signIn,
  test,
  uniqueGroup,
  uniquePath,
  uniqueValue,
  type Group,
  type Written,
} from "./fixtures.ts"
import {
  CUSTOM_SINCE_LABEL,
  kstClock,
  kstInputValue,
  kstTimestamp,
} from "./kst.ts"

// The charts (#107) are read from PostgreSQL only: every figure on them is checked against
// PostgreSQL's own count, and the vault stream is checked to move by exactly the screen's
// own read — the overview's list and inspects — and by nothing the charts add.

const MS_PER_HOUR = 3_600_000
const MS_PER_DAY = 24 * MS_PER_HOUR
const SECONDS_PER_HOUR = 3600
const MIN_SEGMENT_CONTRAST = 3
// Chromium lays boxes out in 1/64 px and centres a mark in its slot by halving the room
// left over in that unit, so a centred mark's centre is the slot's to half of one.
const HALF_LAYOUT_UNIT_PX = 1 / 128
// A runner's routine read, as the runbook (§5) and the backend's 자동 읽기 숨김 define it: a
// value read granted under a runner's provenance. A refused one is not one. Written out on
// purpose, not imported: the runners are bootstrap.RUNNER_PROVENANCE_TO_PRINCIPAL_ENV's keys.
const RUNNER_READ =
  "(event_type = 'read_access' and operation = 'read' " +
  "and provenance in ('gateway_bootstrap', 'batch_bootstrap'))"

function isBuckets(request: Request): boolean {
  return new URL(request.url()).pathname === AUDIT_BUCKETS_PATH
}

function isSearch(request: Request): boolean {
  return new URL(request.url()).pathname === AUDIT_PATH
}

function bounds(request: Request) {
  const url = new URL(request.url())
  return {
    since: url.searchParams.get("since") ?? "",
    until: url.searchParams.get("until") ?? "",
    step: url.searchParams.get("bucket_seconds") ?? "",
  }
}

function presetOf(id: string) {
  const preset = AUDIT_PRESETS.find((item) => item.id === id)
  if (preset === undefined) throw new Error(`no preset ${id}`)
  return preset
}

async function rowIds(page: Page): Promise<string[]> {
  return await page
    .locator("tr[data-entry-id]")
    .evaluateAll((rows) =>
      rows.map((row) => row.getAttribute("data-entry-id") ?? "")
    )
}

/** The events the histogram's bars count, summed from each bar's name. */
async function barsTotal(page: Page): Promise<number> {
  const names = await page
    .locator("[data-bucket-start]")
    .evaluateAll((bars) =>
      bars.map((bar) => bar.getAttribute("aria-label") ?? "")
    )
  return names
    .map((name) => /성공 (\d+)건, 실패 (\d+)건/.exec(name))
    .reduce((sum, counts) => sum + Number(counts?.[1]) + Number(counts?.[2]), 0)
}

/** WCAG relative luminance of a computed `rgb(…)` colour. */
function luminance(color: string): number {
  const match = /rgba?\((\d+), (\d+), (\d+)/.exec(color)
  if (match === null) throw new Error(`not an rgb colour: ${color}`)
  const [r, g, b] = match.slice(1, 4).map((channel) => {
    const value = Number(channel) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (light + 0.05) / (dark + 0.05)
}

/** A colour token as the page resolves it (e.g. `rgb(142, 106, 0)`). */
async function tokenColor(page: Page, token: string): Promise<string> {
  return await page.evaluate((name) => {
    const probe = document.createElement("span")
    probe.style.backgroundColor = `var(${name})`
    document.body.append(probe)
    const color = getComputedStyle(probe).backgroundColor
    probe.remove()
    return color
  }, token)
}

test.describe("audit histogram", () => {
  test("counts the table's own search, and a bar narrows the table to its bucket", async ({
    page,
    lane,
    stream,
  }) => {
    const before = await stream.length()
    const first = page.waitForRequest(isBuckets)
    await signIn(page, lane.keyedUrl, "alice", "#/audit")
    const window = bounds(await first)
    const [events, failed] = pgRows(
      "select count(*), count(*) filter (where event_type in ('permission_denied', 'decrypt_failure')) " +
        `from vault_audit.audit_events where occurred_at >= '${window.since}' and occurred_at < '${window.until}'`
    )[0].split("|")
    expect(Number(failed)).toBeGreaterThan(0)
    await expect(page.getByTestId("histogram-total")).toHaveText(
      `합계 ${events}건 · 성공 ${Number(events) - Number(failed)}건 · 실패 ${failed}건`
    )

    // Under the bars, a mark in each bucket PostgreSQL has a change in, and one in each it
    // has a failure in. The seed has both in this window, so an empty band cannot pass.
    const markedBuckets = (condition: string) =>
      pgRows(
        "select distinct (extract(epoch from date_bin(" +
          `'${window.step} seconds', occurred_at, '${window.since}')) * 1000)::bigint ` +
          "from vault_audit.audit_events " +
          `where occurred_at >= '${window.since}' and occurred_at < '${window.until}' ` +
          `and ${condition} order by 1`
      ).map(Number)
    const bands = {
      changes: markedBuckets("is_lifecycle"),
      failures: markedBuckets(
        "event_type in ('permission_denied', 'decrypt_failure')"
      ),
    }
    for (const [band, buckets] of Object.entries(bands)) {
      expect(buckets.length, band).toBeGreaterThan(0)
      expect(
        await page
          .locator(`[data-mark="${band}"]`)
          .evaluateAll((marks) =>
            marks.map((mark) =>
              Date.parse(mark.getAttribute("data-bucket") ?? "")
            )
          ),
        band
      ).toEqual(buckets)
    }
    // ... and each mark is drawn under its own bar: their centres line up.
    const offsets = await page.locator("[data-mark]").evaluateAll((marks) =>
      marks.map((mark) => {
        const bar = document.querySelector(
          `[data-bucket-start="${mark.getAttribute("data-bucket")}"]`
        )
        const centre = (box: DOMRect) => box.left + box.width / 2
        return {
          mark: `${mark.getAttribute("data-mark")} ${mark.getAttribute("data-bucket")}`,
          offset:
            bar === null
              ? null
              : Math.abs(
                  centre(mark.getBoundingClientRect()) -
                    centre(bar.getBoundingClientRect())
                ),
        }
      })
    )
    expect(offsets.length).toBeGreaterThan(0)
    for (const { mark, offset } of offsets) {
      expect(offset, mark).not.toBeNull()
      expect(offset, mark).toBeLessThanOrEqual(HALF_LAYOUT_UNIT_PX)
    }
    // Each bar's name gives its bucket's change count, as PostgreSQL counts it.
    const changes = new Map(
      pgRows(
        "select (extract(epoch from date_bin(" +
          `'${window.step} seconds', occurred_at, '${window.since}')) * 1000)::bigint, count(*) ` +
          "from vault_audit.audit_events " +
          `where occurred_at >= '${window.since}' and occurred_at < '${window.until}' ` +
          "and is_lifecycle group by 1"
      ).map((line) => {
        const [start, count] = line.split("|").map(Number)
        return [start, count] as const
      })
    )
    const named = await page
      .locator("[data-bucket-start]")
      .evaluateAll((bars) =>
        bars.map((bar) => ({
          start: Date.parse(bar.getAttribute("data-bucket-start") ?? ""),
          changes: Number(
            /변경 (\d+)건/.exec(bar.getAttribute("aria-label") ?? "")?.[1]
          ),
        }))
      )
    expect(named.length).toBeGreaterThan(0)
    expect(named, "변경 in each bar's name").toEqual(
      named.map(({ start }) => ({ start, changes: changes.get(start) ?? 0 }))
    )

    // The bar holding s-own-1 (40 minutes old) narrows table and histogram to its bucket.
    const ownMs = Number(
      pgRows(
        "select floor(extract(epoch from occurred_at) * 1000)::bigint from vault_audit.audit_events " +
          "where stream_entry_id = 's-own-1'"
      )[0]
    )
    const bars = page.locator("[data-bucket-start]")
    const edges = await bars.evaluateAll((items) =>
      items.map((item) => ({
        start: item.getAttribute("data-bucket-start") ?? "",
        end: item.getAttribute("data-bucket-end") ?? "",
      }))
    )
    const index = edges.findIndex(
      (edge) => Date.parse(edge.start) <= ownMs && ownMs < Date.parse(edge.end)
    )
    expect(index).toBeGreaterThanOrEqual(0)
    const bar = edges[index]
    await expect(bars.nth(index)).toHaveAccessibleName(
      new RegExp(
        `\\(${DISPLAY_TIME_ZONE_LABEL}\\) 성공 \\d+건, 실패 \\d+건, 변경 \\d+건, 이 구간으로 좁히기$`
      )
    )
    const searched = page.waitForRequest(isSearch)
    const counted = page.waitForRequest(isBuckets)
    await bars.nth(index).click()
    for (const sent of [bounds(await searched), bounds(await counted)]) {
      expect(Date.parse(sent.since)).toBe(Date.parse(bar.start))
      expect(Date.parse(sent.until)).toBe(Date.parse(bar.end))
    }
    const expected = pgRows(
      `select stream_entry_id from vault_audit.audit_events where occurred_at >= '${bar.start}' ` +
        `and occurred_at < '${bar.end}' order by occurred_at desc, stream_entry_id desc`
    )
    expect(expected).toContain("s-own-1")
    await expect(page.getByTestId("audit-row-count")).toHaveText(
      String(expected.length)
    )
    expect(await rowIds(page)).toEqual(expected)
    await expect(
      page
        .getByRole("group", { name: "기간" })
        .getByRole("button", { name: "직접 지정" })
    ).toHaveAttribute("aria-pressed", "true")
    await expect(page.getByTestId("histogram-total")).toContainText(
      `합계 ${expected.length}건`
    )

    // Searching and counting the audit projection read nothing from the vault.
    await settle(page)
    expect(await stream.length()).toBe(before)
  })

  test("names the newest replicated event, as PostgreSQL has it", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/audit")
    const latest = page.getByTestId("latest-replicated")
    await expect(latest).toBeVisible()
    const [newest] = pgRows(
      "select to_json(max(occurred_at)) #>> '{}' from vault_audit.audit_events"
    )
    await expect(latest).toContainText(
      `마지막 이벤트 ${kstTimestamp(newest)} ${DISPLAY_TIME_ZONE_TAG}`
    )
    expect(
      Date.parse((await latest.locator("time").getAttribute("datetime")) ?? "")
    ).toBe(Date.parse(newest))
  })

  test("marks where pruned access rows end in a window older than the retention", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/audit")
    await expect(page.getByTestId("histogram-total")).toBeVisible()
    await expect(page.getByTestId("retention-boundary")).toHaveCount(0)
    const since = kstInputValue(Date.now() - 100 * MS_PER_DAY)
    await page
      .getByRole("group", { name: "기간" })
      .getByRole("button", { name: "직접 지정" })
      .click()
    await page.getByLabel(CUSTOM_SINCE_LABEL).fill(since)
    const counted = page.waitForRequest(isBuckets)
    await page.getByRole("button", { name: "기간 적용" }).click()
    await counted
    await expect(page.getByTestId("retention-boundary")).toContainText(
      `${DISPLAY_TIME_ZONE_TAG} 이전: 평문 보기·변경만 (접근 ${ACCESS_RETENTION_DAYS}일 보존)`
    )
  })

  test("every preset's window fits the session's audit_limits", async ({
    lane,
  }) => {
    // The UI reads a preset in its own step without asking the limits (lib/audit-range.ts
    // histogramBucketSeconds), so a limit moved past a preset is caught here.
    const alice = await apiSignIn(lane.keyedUrl, "alice")
    const session = await alice.context.get(SESSION_PATH)
    const limits: AuditLimits = (await session.json()).audit_limits
    await alice.context.dispose()
    expect(limits.bucket_min_seconds).toBeGreaterThan(0)
    for (const { id, seconds, stepSeconds } of AUDIT_PRESETS) {
      expect(stepSeconds, `${id} step`).toBeGreaterThanOrEqual(
        limits.bucket_min_seconds
      )
      // Off a step boundary the window is one step longer than its span (resolvePreset).
      expect(
        (seconds + stepSeconds) / stepSeconds,
        `${id} buckets`
      ).toBeLessThanOrEqual(limits.buckets_max)
    }
  })

  test("is not drawn, and not read, without a since", async ({
    page,
    lane,
    traffic,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/audit")
    await expect(page.getByTestId("histogram-total")).toBeVisible()
    await page
      .getByRole("group", { name: "기간" })
      .getByRole("button", { name: "직접 지정" })
      .click()
    const sentAt = Date.now()
    const searched = page.waitForRequest(isSearch)
    await page.getByRole("button", { name: "기간 적용" }).click()
    expect(bounds(await searched).since).toBe("")
    await expect(page.getByTestId("histogram-hidden")).toBeVisible()
    await settle(page)
    expect(
      traffic
        .apiRequests(sentAt)
        .filter(
          (request) => new URL(request.url).pathname === AUDIT_BUCKETS_PATH
        )
    ).toEqual([])
  })

  test("자동 읽기 숨김 is off when the screen opens; on, it sets the runners' value reads aside from the table and the bars alike, and says how many", async ({
    page,
    lane,
  }) => {
    const opened = page.waitForRequest(isSearch)
    const firstCounted = page.waitForRequest(isBuckets)
    await signIn(page, lane.keyedUrl, "alice", "#/audit")
    const toggle = page.getByRole("switch", { name: "자동 읽기 숨김" })
    const total = page.getByTestId("histogram-total")
    const note = page.getByTestId("audit-runner-reads")
    const runnerRows = page.locator('tr[data-entry-id^="p-"]')
    const hides = (request: Request) =>
      new URL(request.url()).searchParams.get("hide_runner_reads")
    const inWindow = (window: { since: string; until: string }) =>
      `occurred_at >= '${window.since}' and occurred_at < '${window.until}'`
    /** PostgreSQL's events and failures in a window, under a condition. */
    const counted = (
      window: { since: string; until: string },
      where: string
    ) => {
      const [events, failed] = pgRows(
        "select count(*), count(*) filter (where event_type in ('permission_denied', 'decrypt_failure')) " +
          `from vault_audit.audit_events where ${inWindow(window)} and ${where}`
      )[0]
        .split("|")
        .map(Number)
      return { events, failed }
    }
    const totalText = ({
      events,
      failed,
    }: {
      events: number
      failed: number
    }) => `합계 ${events}건 · 성공 ${events - failed}건 · 실패 ${failed}건`

    // Off when the screen opens: nothing is sent for it, and every event is counted, the runners'
    // reads (the seed's pager rows) among them.
    await expect(toggle).not.toBeChecked()
    for (const request of [await opened, await firstCounted])
      expect(hides(request)).toBeNull()
    await expect(total).toHaveText(
      totalText(counted(bounds(await firstCounted), "true"))
    )
    await expect(runnerRows).not.toHaveCount(0)
    await expect(note).toHaveCount(0)

    // On: the search and its buckets leave the runner reads out, and keep the refused one.
    const searched = page.waitForRequest(isSearch)
    const recounted = page.waitForRequest(isBuckets)
    await toggle.click()
    await expect(toggle).toBeChecked()
    await searched
    const window = bounds(await recounted)
    const shown = counted(window, `${RUNNER_READ} is not true`)
    const [hidden] = pgRows(
      `select count(*) from vault_audit.audit_events where ${inWindow(window)} and ${RUNNER_READ}`
    ).map(Number)
    expect(hidden).toBeGreaterThan(0)
    // One page holds them all, so the table's rows are all of them.
    expect(shown.events).toBeLessThanOrEqual(AUDIT_PAGE_SIZE)
    const ids = pgRows(
      `select stream_entry_id from vault_audit.audit_events where ${inWindow(window)} ` +
        `and ${RUNNER_READ} is not true order by occurred_at desc, stream_entry_id desc`
    )
    expect(ids).toContain("s-denied-1")
    await expect(page.getByTestId("audit-row-count")).toHaveText(
      String(shown.events)
    )
    expect(await rowIds(page)).toEqual(ids)
    await expect.poll(() => barsTotal(page), "the bars' sum").toBe(shown.events)
    await expect(total).toHaveText(
      `${totalText(shown)} · 자동 읽기 ${hidden}건 숨김`
    )
    await expect(note).toHaveText(`자동 읽기 ${hidden}건 숨김`)
    await expect(page.getByTestId("audit-applied")).not.toContainText(
      "조건 없음"
    )

    // Another period while its counts are on the way: the line names no count, as the one
    // it had was the last search's.
    const held = await holdReads(
      page,
      (url) => url.pathname === AUDIT_BUCKETS_PATH
    )
    const weekly = page.waitForRequest(isBuckets)
    await page
      .getByRole("group", { name: "기간" })
      .getByRole("button", { name: presetOf("7d").label, exact: true })
      .click()
    const week = bounds(await weekly)
    expect(hides(await weekly)).toBe("1")
    await expect(note).toHaveText("자동 읽기 숨김 켬")
    await held.release()
    const [hiddenInWeek] = pgRows(
      `select count(*) from vault_audit.audit_events where ${inWindow(week)} and ${RUNNER_READ}`
    ).map(Number)
    await expect(note).toHaveText(`자동 읽기 ${hiddenInWeek}건 숨김`)

    // 직접 지정 without a start reads no buckets: the line says there is no count, and gives
    // none from before.
    const unbounded = page.waitForRequest(isSearch)
    await page
      .getByRole("group", { name: "기간" })
      .getByRole("button", { name: "직접 지정" })
      .click()
    await page.getByRole("button", { name: "기간 적용" }).click()
    const open = await unbounded
    expect(bounds(open).since).toBe("")
    expect(hides(open)).toBe("1")
    await expect(page.getByTestId("histogram-hidden")).toBeVisible()
    await expect(note).toHaveText(
      "자동 읽기 숨김 켬 · 건수 없음 (분포를 읽지 않음)"
    )

    // Off again, over 24시간: every event is back.
    const daily = page.waitForRequest(isBuckets)
    await page
      .getByRole("group", { name: "기간" })
      .getByRole("button", { name: presetOf("24h").label, exact: true })
      .click()
    expect(hides(await daily)).toBe("1")
    const unhidden = page.waitForRequest(
      (request) => isBuckets(request) && hides(request) === null
    )
    await toggle.click()
    await expect(toggle).not.toBeChecked()
    await expect(total).toHaveText(
      totalText(counted(bounds(await unhidden), "true"))
    )
    await expect(runnerRows).not.toHaveCount(0)
    await expect(note).toHaveCount(0)

    // 「초기화」 turns it off with the rest. Both reads of turning it on are in first, so the
    // next search is the reset's.
    const on = Promise.all(
      [isSearch, isBuckets].map((kind) =>
        page.waitForRequest(
          (request) => kind(request) && hides(request) === "1"
        )
      )
    )
    await toggle.click()
    await expect(toggle).toBeChecked()
    await on
    const cleared = page.waitForRequest(isSearch)
    await page.getByRole("button", { name: "초기화" }).click()
    await expect(toggle).not.toBeChecked()
    expect(hides(await cleared)).toBeNull()
    await expect(note).toHaveCount(0)
  })

  for (const colorScheme of ["light", "dark"] as const) {
    test(`bar segments stand out from the chart by 3:1 or more (${colorScheme})`, async ({
      page,
      lane,
    }) => {
      await page.emulateMedia({ colorScheme })
      await signIn(page, lane.keyedUrl, "alice", "#/audit")
      const failure = page.locator('[data-segment="failure"]').first()
      const success = page.locator('[data-segment="success"]').first()
      await expect(failure).toBeVisible()
      await expect(success).toBeVisible()
      const colors = await page.evaluate(() => {
        const opaque = (element: Element | null): string => {
          for (let node = element; node; node = node.parentElement) {
            const color = getComputedStyle(node).backgroundColor
            if (color !== "rgba(0, 0, 0, 0)" && color !== "transparent")
              return color
          }
          throw new Error("no opaque background")
        }
        const fill = (selector: string) =>
          getComputedStyle(document.querySelector(selector) as Element)
            .backgroundColor
        return {
          chart: opaque(
            document.querySelector('[data-testid="audit-histogram"]')
          ),
          failure: fill('[data-segment="failure"]'),
          success: fill('[data-segment="success"]'),
        }
      })
      // axe does not judge graphics (WCAG 1.4.11); the fills are measured here.
      expect(
        contrast(colors.failure, colors.chart),
        `failure ${colors.failure} on ${colors.chart}`
      ).toBeGreaterThanOrEqual(MIN_SEGMENT_CONTRAST)
      expect(
        contrast(colors.success, colors.chart),
        `success ${colors.success} on ${colors.chart}`
      ).toBeGreaterThanOrEqual(MIN_SEGMENT_CONTRAST)

      await page.getByRole("button", { name: "표로 보기" }).click()
      await expect(page.locator("tr[data-bucket-row]").first()).toBeVisible()
      for (const name of [
        `시작 (${DISPLAY_TIME_ZONE_LABEL})`,
        `끝 (${DISPLAY_TIME_ZONE_LABEL})`,
        "변경",
      ]) {
        await expect(
          page.getByRole("columnheader", { name, exact: true })
        ).toBeVisible()
      }
      await expectAccessible(page, `histogram with its table (${colorScheme})`)
    })
  }
})

test("the overview's sparklines read PostgreSQL only, alongside the overview's own read", async ({
  page,
  lane,
  stream,
}) => {
  const preset = presetOf(LEDGER_SERIES_PRESET)
  const mark = await stream.mark()
  const series = page.waitForRequest(isBuckets)
  await signIn(page, lane.keyedUrl, "alice", "#/overview")
  const window = bounds(await series)
  const keylessCell = page.getByTestId("series-keyless")
  await expect(keylessCell).toBeVisible()

  // The series is the preset's window, in its steps.
  expect(window.step).toBe(String(preset.stepSeconds))
  expect([preset.seconds, preset.seconds + preset.stepSeconds]).toContain(
    (Date.parse(window.until) - Date.parse(window.since)) / 1000
  )
  // Its steps start on KST's clock — 00, 06, 12 and 18 o'clock for 6 hours — not UTC's.
  for (const bound of [window.since, window.until]) {
    const hour = /^(\d{2}):00:00$/.exec(kstClock(bound))?.[1]
    expect(hour, `${bound} → ${kstClock(bound)}`).toBeDefined()
    expect(Number(hour) % (preset.stepSeconds / SECONDS_PER_HOUR)).toBe(0)
  }
  const [keyless] = pgRows(
    "select count(*) from vault_audit.audit_events where can_decrypt is false " +
      `and provenance is distinct from '${ADMIN_PROVENANCE}' ` +
      `and occurred_at >= '${window.since}' and occurred_at < '${window.until}'`
  )
  expect(Number(keyless)).toBeGreaterThan(0)
  await expect(keylessCell).toHaveText(keyless)
  await expect(
    page.locator('tr[data-ledger="keyless"] svg[role="img"]')
  ).toHaveAttribute(
    "aria-label",
    new RegExp(
      `^${preset.label} 추이 합계 ${keyless}건, 최대 \\d+건, ${preset.stepSeconds / SECONDS_PER_HOUR}시간 단위$`
    )
  )
  for (const row of ["denied", "decrypt-failures", "read-access"]) {
    await expect(page.getByTestId(`series-${row}`)).toHaveText(/^\d+$/)
  }
  await expect(page.getByTestId("latest-replicated")).toBeVisible()

  // The vault saw the overview's own read and nothing else: one list, one inspect a path.
  await settle(page)
  const events = await stream.since(mark)
  const paths = await stream.pathCount()
  expect(
    events.filter((event) => event.fields.operation === "list")
  ).toHaveLength(1)
  expect(
    events.filter((event) => event.fields.operation === "inspect")
  ).toHaveLength(paths)
  expect(events).toHaveLength(1 + paths)

  // The audit screen and its histogram add nothing.
  const before = await stream.length()
  await page.getByRole("link", { name: "감사", exact: true }).click()
  await expect(page.getByTestId("histogram-total")).toBeVisible()
  await settle(page)
  expect(await stream.length()).toBe(before)
})

test.describe("version timeline", () => {
  const path = uniquePath("wmah-charts", "HISTORY")
  const idPrefix = `chart-history-${path.split("/")[0]}`
  let older: Written
  let newer: Written

  test.beforeAll(async ({ lane }) => {
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    older = await apiWrite(bob, path, uniqueValue("history-1"), true)
    newer = await apiWrite(bob, path, uniqueValue("history-2"), false)
    await bob.context.dispose()
    // Nothing projects the stream during the lane, so the path's lifecycle rows are
    // written here: activate v1 → v2 → back to v1 → switch off → v2. Keyed lifecycle rows
    // three days old, on a path of its own: no overview figure the other specs pin moves.
    const v1 = older.version
    const v2 = newer.version
    const rows: [string, string | null, string | null, string | null][] = [
      ["secret_activate", v1, null, v1],
      ["secret_activate", v2, v1, v2],
      ["secret_activate", v1, v2, v1],
      ["secret_deactivate", null, v1, null],
      ["secret_activate", v2, null, v2],
    ]
    const quote = (value: string | null) =>
      value === null ? "null" : `'${value}'`
    pgExec(
      "insert into vault_audit.audit_events (stream_entry_id, event_type, occurred_at, secret_path, " +
        "version, provenance, actor, outcome, is_lifecycle, can_decrypt, prior_active_version, active_version) values " +
        rows
          .map(
            ([event, version, prior, active], index) =>
              `('${idPrefix}-${index + 1}', '${event}', now() - interval '3 days' + interval '${index} hours', ` +
              `'${path}', ${quote(version)}, '${ADMIN_PROVENANCE}', 'bob', 'ok', true, true, ` +
              `${quote(prior)}, ${quote(active)})`
          )
          .join(", ")
    )
  })

  test.afterAll(() => {
    pgExec(
      `delete from vault_audit.audit_events where stream_entry_id like '${idPrefix}-%'`
    )
  })

  for (const colorScheme of ["light", "dark"] as const) {
    test(`lists every change in order, with the rollback and the switch-off named (${colorScheme})`, async ({
      page,
      lane,
      stream,
    }) => {
      await page.emulateMedia({ colorScheme })
      const mark = await stream.mark()
      await signIn(page, lane.keyedUrl, "alice", `#/secrets/${path}`)
      const items = page.getByTestId("version-history-list").locator("li")
      await expect(items).toHaveCount(5)
      expect(
        await items.evaluateAll((lines) =>
          lines.map((line) => line.getAttribute("data-history-kind"))
        )
      ).toEqual(["activate", "activate", "rollback", "off", "activate"])
      await expect(items.filter({ hasText: "롤백" })).toHaveCount(1)
      await expect(items.filter({ hasText: "꺼짐" })).toHaveCount(1)
      await expect(
        page
          .locator('[data-slot="card"]')
          .filter({ has: page.getByTestId("version-history-list") })
      ).toContainText(`시각 ${DISPLAY_TIME_ZONE_TAG}`)
      await expect(items.nth(2)).toContainText(
        `${older.version}로 롤백 (${newer.version} → ${older.version})`
      )
      await expectAccessible(page, `version timeline (${colorScheme})`)

      // The page read the vault once — its own detail — and the timeline not at all.
      await settle(page)
      const events = await stream.since(mark)
      expect(events.map((event) => event.fields.operation)).toEqual(["inspect"])
    })
  }
})

test.describe("rotation age", () => {
  test("sorts the groups and their paths by the activation instant, never-activated last", async ({
    page,
    lane,
  }) => {
    // Three groups under one env, whatever other specs left in the lane: G1 holds the two
    // oldest activations and a path never activated, G2 the newest, G3 only a path never
    // activated. Written in this order, so the server stamps them in it.
    const g1 = uniqueGroup("wmah-charts")
    const sibling = (service: string): Group => ({
      env: g1.env,
      service,
      key: `${g1.env}/${service}`,
    })
    const g2 = sibling("wmah-charts-b")
    const g3 = sibling("wmah-charts-c")
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    for (const [path, activate] of [
      [pathIn(g1, "AGED_FIRST"), true],
      [pathIn(g1, "AGED_SECOND"), true],
      [pathIn(g1, "NEVER_ACTIVE"), false],
      [pathIn(g2, "AGED_THIRD"), true],
      [pathIn(g3, "NEVER_ONLY"), false],
    ] as const) {
      await apiWrite(bob, path, uniqueValue("age"), activate)
    }
    await bob.context.dispose()
    await signIn(page, lane.keyedUrl, "alice", "#/inventory")
    await expandAllGroups(page)
    const head = page.getByRole("columnheader", { name: "활성 후 경과일" })

    type Shown = { key: string; paths: { name: string; at: string }[] }[]
    /** Every group in table order, each with its paths and their activation stamps. */
    const order = async (): Promise<Shown> =>
      await page.evaluate(() => {
        const rows = [
          ...document.querySelectorAll<HTMLTableRowElement>("tr[data-path]"),
        ]
        return [
          ...document.querySelectorAll<HTMLTableRowElement>("tr[data-group]"),
        ].map((group) => ({
          key: group.dataset.group ?? "",
          paths: rows
            .filter((row) => row.dataset.groupOf === group.dataset.group)
            .map((row) => ({
              name: (row.dataset.path ?? "").split("/")[2],
              at: row.dataset.activatedAt ?? "",
            })),
        }))
      })
    /** This test's three groups and their paths' names, in table order. */
    const ours = (groups: Shown) =>
      groups
        .filter((group) => [g1, g2, g3].some((item) => item.key === group.key))
        .map((group) => [group.key, group.paths.map((path) => path.name)])
    const everyPath = (groups: Shown) =>
      groups
        .flatMap((group) =>
          group.paths.map((path) => `${group.key}/${path.name}`)
        )
        .sort()
    /** The sort's rule over every group in the lane: inside a group the stamped paths in
     * `direction` of their instant, then the rest; the groups by their first path the same
     * way, groups with no stamp last, ties by key. */
    const expectSorted = (groups: Shown, direction: 1 | -1) => {
      expect(everyPath(groups)).toEqual(everyPath(unsorted))
      // ≥ 0 when `earlier` may come before `later`.
      const step = (earlier: string, later: string) =>
        direction * (Date.parse(later) - Date.parse(earlier))
      for (const group of groups) {
        const stamped = group.paths.filter((path) => path.at !== "")
        expect(
          group.paths.slice(stamped.length).every((path) => path.at === ""),
          group.key
        ).toBe(true)
        stamped.slice(1).forEach((path, index) => {
          const before = stamped[index]
          expect(
            step(before.at, path.at),
            `${group.key}: ${before.name} then ${path.name}`
          ).toBeGreaterThanOrEqual(0)
        })
      }
      const firsts = groups.map((group) => ({
        key: group.key,
        at: group.paths[0].at,
      }))
      firsts.slice(1).forEach((group, index) => {
        const before = firsts[index]
        const name = `${before.key} then ${group.key}`
        expect(before.at === "" && group.at !== "", name).toBe(false)
        const tie =
          (before.at === "" && group.at === "") ||
          (before.at !== "" &&
            group.at !== "" &&
            step(before.at, group.at) === 0)
        if (tie) expect(before.key < group.key, name).toBe(true)
        else if (before.at !== "" && group.at !== "")
          expect(step(before.at, group.at), name).toBeGreaterThan(0)
      })
    }
    await expect(head).toHaveAttribute("aria-sort", "none")
    const unsorted = await order()
    // Unsorted, the groups go by key.
    const keys = unsorted.map((group) => group.key)
    expect(keys).toEqual([...keys].sort())
    expect(ours(unsorted).map(([key]) => key)).toEqual([g1.key, g2.key, g3.key])

    // Descending age: the oldest activation first, at both levels.
    await head.getByRole("button").click()
    await expect(head).toHaveAttribute("aria-sort", "descending")
    const descending = await order()
    expect(ours(descending)).toEqual([
      [g1.key, ["AGED_FIRST", "AGED_SECOND", "NEVER_ACTIVE"]],
      [g2.key, ["AGED_THIRD"]],
      [g3.key, ["NEVER_ONLY"]],
    ])
    expectSorted(descending, 1)
    await head.getByRole("button").click()
    await expect(head).toHaveAttribute("aria-sort", "ascending")
    const ascending = await order()
    expect(ours(ascending)).toEqual([
      [g2.key, ["AGED_THIRD"]],
      [g1.key, ["AGED_SECOND", "AGED_FIRST", "NEVER_ACTIVE"]],
      [g3.key, ["NEVER_ONLY"]],
    ])
    expectSorted(ascending, -1)
    await expectAccessible(page, "inventory sorted by rotation age")
    await head.getByRole("button").click()
    await expect(head).toHaveAttribute("aria-sort", "none")
    expect(await order()).toEqual(unsorted)
  })

  test(`warns past ${ROTATION_AGE_WARN_DAYS} days, counted at the inventory read`, async ({
    page,
    lane,
  }) => {
    const path = uniquePath("wmah-charts", "AGED")
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    await apiWrite(bob, path, uniqueValue("aged"), true)
    // The activation was stamped by the server no later than this.
    const tAfter = Date.now()
    await bob.context.dispose()

    // The browser's clock only: the server, Redis and PostgreSQL keep the real time.
    await page.clock.install()
    await page.clock.setSystemTime(
      tAfter + (ROTATION_AGE_WARN_DAYS + 1) * MS_PER_DAY + MS_PER_HOUR
    )
    await signIn(page, lane.keyedUrl, "alice", "#/inventory")
    await expandGroupOf(page, path)
    const row = page.locator(`tr[data-path="${path}"]`)
    await expect(row).toContainText(`${ROTATION_AGE_WARN_DAYS + 1}일`)
    await expect(row.locator('[data-status="warning"]')).toHaveText(
      `${ROTATION_AGE_WARN_DAYS}일 넘음`
    )
    // The bar itself turns to the warning colour, full at the threshold.
    await expect(row.getByTestId("rotation-age-bar")).toHaveCSS(
      "background-color",
      await tokenColor(page, "--warning")
    )
  })

  test("shows no warning for a path activated today", async ({
    page,
    lane,
  }) => {
    const path = uniquePath("wmah-charts", "FRESH")
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    await apiWrite(bob, path, uniqueValue("fresh"), true)
    await bob.context.dispose()
    await signIn(page, lane.keyedUrl, "alice", "#/inventory")
    await expandGroupOf(page, path)
    const row = page.locator(`tr[data-path="${path}"]`)
    await expect(row).toContainText("0일")
    await expect(row.locator('[data-status="warning"]')).toHaveCount(0)
    await expect(row.getByTestId("rotation-age-bar")).toHaveCSS(
      "background-color",
      await tokenColor(page, "--chart-1")
    )
  })
})
