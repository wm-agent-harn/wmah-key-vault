import type { Locator, Page, Request } from "@playwright/test"

import {
  ADMIN_LOOKUP_OPERATIONS,
  ADMIN_PROVENANCE,
  AUDIT_BUCKETS_PATH,
  AUDIT_PRESETS,
  DISPLAY_TIME_ZONE_TAG,
  OVERVIEW_DEFAULT_PRESET,
  OVERVIEW_PATH,
  RECENT_EVENTS_LIMIT,
} from "../src/lib/constants.ts"
import { expectAccessible } from "./accessibility.ts"
import { expect, pgExec, pgRows, settle, signIn, test } from "./fixtures.ts"
import { kstInputValue, kstTimestamp } from "./kst.ts"
import { AUDIT_STATEMENT_TIMEOUT_MS } from "./lane.ts"
import { expectPageFits, HEIGHT, WIDTHS } from "./viewport.ts"

// The overview's 읽기와 변경 and 최근 감사 이벤트: every figure against PostgreSQL's own, and
// a change of period that reads PostgreSQL alone.

const MS_PER_SECOND = 1000
const MS_PER_MINUTE = 60 * MS_PER_SECOND
// Every read waiting on the held audit table is cancelled by PostgreSQL after one statement
// timeout; as long again for the rest of the request.
const REFUSED_WITHIN_MS = 2 * AUDIT_STATEMENT_TIMEOUT_MS

function pathOf(request: { url: string | (() => string) }): string {
  return new URL(typeof request.url === "string" ? request.url : request.url())
    .pathname
}

function isBuckets(request: Request): boolean {
  return pathOf(request) === AUDIT_BUCKETS_PATH
}

// From the browser's request, or from the one Traffic recorded.
function bounds(request: { url: string | (() => string) }) {
  const params = new URL(
    typeof request.url === "string" ? request.url : request.url()
  ).searchParams
  return {
    since: params.get("since") ?? "",
    until: params.get("until") ?? "",
    step: Number(params.get("bucket_seconds")),
  }
}

function presetOf(id: string) {
  const preset = AUDIT_PRESETS.find((item) => item.id === id)
  if (preset === undefined) throw new Error(`no preset ${id}`)
  return preset
}

function periodButton(page: Page, label: string) {
  return page
    .getByRole("group", { name: "기간" })
    .getByRole("button", { name: label, exact: true })
}

type Bucket = { start: number; reads: number; changes: number }

/** PostgreSQL's own count of value reads and changes per bucket that has any. */
function countedBuckets(window: ReturnType<typeof bounds>): Bucket[] {
  return pgRows(
    "select extract(epoch from date_bin(" +
      `'${window.step} seconds', occurred_at, '${window.since}'))::bigint, ` +
      "count(*) filter (where event_type = 'read_access' and operation = 'read'), " +
      "count(*) filter (where is_lifecycle) from vault_audit.audit_events " +
      `where occurred_at >= '${window.since}' and occurred_at < '${window.until}' ` +
      "group by 1 order by 1"
  )
    .map((row) => row.split("|").map(Number))
    .map(([start, reads, changes]) => ({ start, reads, changes }))
    .filter(({ reads, changes }) => reads + changes > 0)
}

const total = (buckets: Bucket[], count: "reads" | "changes") =>
  buckets.reduce((sum, bucket) => sum + bucket[count], 0)

/** The chart shows `window`, no longer marked busy. */
async function expectChartWindow(
  page: Page,
  window: ReturnType<typeof bounds>
) {
  const chart = page.getByTestId("activity-chart")
  // The same instants, compared as times: the request says .000Z, the answer Z.
  await expect
    .poll(async () =>
      Promise.all(
        ["data-since", "data-until"].map(async (name) =>
          Date.parse((await chart.getAttribute(name)) ?? "")
        )
      )
    )
    .toEqual([Date.parse(window.since), Date.parse(window.until)])
  await expect(chart).not.toHaveAttribute("aria-busy")
}

/** The chart shows `window` and exactly PostgreSQL's counts over it: totals, marks, table. */
async function expectChart(page: Page, window: ReturnType<typeof bounds>) {
  await expectChartWindow(page, window)
  const chart = page.getByTestId("activity-chart")
  const counted = countedBuckets(window)
  // The seed's reads and writes are in every period checked here, so zeros cannot pass.
  expect(total(counted, "reads")).toBeGreaterThan(0)
  expect(total(counted, "changes")).toBeGreaterThan(0)
  await expect(page.getByTestId("activity-total-reads")).toHaveText(
    String(total(counted, "reads"))
  )
  await expect(page.getByTestId("activity-total-changes")).toHaveText(
    String(total(counted, "changes"))
  )
  const rows = await page.locator("tr[data-activity-row]").evaluateAll((all) =>
    all.map((row) => ({
      start: row.getAttribute("data-activity-row") ?? "",
      cells: [...row.children].map((cell) => cell.textContent ?? ""),
    }))
  )
  const seconds =
    (Date.parse(window.until) - Date.parse(window.since)) / MS_PER_SECOND
  expect(rows).toHaveLength(Math.ceil(seconds / window.step))
  expect(
    rows
      .map(({ start, cells }) => ({
        start: Date.parse(start) / MS_PER_SECOND,
        reads: Number(cells[2]),
        changes: Number(cells[3]),
      }))
      .filter(({ reads, changes }) => reads + changes > 0)
  ).toEqual(counted)
  for (const { start, cells } of rows)
    expect(cells[0]).toBe(kstTimestamp(start))
  // One bar a bucket with reads, one mark a bucket with changes.
  for (const mark of ["reads", "changes"] as const)
    await expect(
      chart.locator(`[data-column] [data-segment="${mark}"]`)
    ).toHaveCount(counted.filter((bucket) => bucket[mark] > 0).length)
}

/** The freshness line in `card` names `newest`, in KST and as its instant. */
async function expectLatestReplicated(card: Locator, newest: string) {
  const latest = card.getByTestId("latest-replicated")
  await expect(latest).toBeVisible()
  await expect(latest).toContainText(
    `가장 최근 복제된 이벤트 ${kstTimestamp(newest)} ${DISPLAY_TIME_ZONE_TAG}`
  )
  expect(
    Date.parse((await latest.locator("time").getAttribute("datetime")) ?? "")
  ).toBe(Date.parse(newest))
}

test.describe("overview activity", () => {
  test("reads and changes are PostgreSQL's, and another period reads nothing from the vault", async ({
    page,
    lane,
    stream,
    traffic,
  }) => {
    const first = page.waitForRequest(isBuckets)
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    const opened = presetOf(OVERVIEW_DEFAULT_PRESET)
    await expect(periodButton(page, opened.label)).toHaveAttribute(
      "aria-pressed",
      "true"
    )
    await page.getByRole("button", { name: "표로 보기" }).click()
    const weekly = bounds(await first)
    expect(weekly.step).toBe(opened.stepSeconds)
    await expectChart(page, weekly)
    await settle(page)
    const ledger = await page.locator("table:has(tr[data-ledger])").innerText()
    const mark = await stream.mark()
    const since = Date.now()

    // 24시간: one read, of PostgreSQL. The ledger's 7일 and its verdicts stay as they are.
    const day = presetOf("24h")
    const second = page.waitForRequest(isBuckets)
    await periodButton(page, day.label).click()
    const daily = bounds(await second)
    expect(daily.step).toBe(day.stepSeconds)
    await expectChart(page, daily)
    expect(await page.locator("table:has(tr[data-ledger])").innerText()).toBe(
      ledger
    )
    await expect(page.getByTestId("activity")).toContainText(day.label)

    // Back on 7일: read once already, so nothing is asked at all.
    await periodButton(page, opened.label).click()
    await expectChart(page, weekly)

    // 직접 지정: the window as typed, in KST.
    const until = Math.floor(Date.now() / MS_PER_MINUTE) * MS_PER_MINUTE
    const from = until - 12 * 60 * MS_PER_MINUTE
    await periodButton(page, "직접 지정").click()
    await page.getByLabel("since").fill(kstInputValue(from))
    await page.getByLabel("until").fill(kstInputValue(until))
    const third = page.waitForRequest(isBuckets)
    await page.getByRole("button", { name: "기간 적용" }).click()
    const custom = bounds(await third)
    expect([custom.since, custom.until].map(Date.parse)).toEqual([from, until])
    await expectChart(page, custom)

    await settle(page)
    expect(traffic.apiRequests(since).map(pathOf)).toEqual([
      AUDIT_BUCKETS_PATH,
      AUDIT_BUCKETS_PATH,
    ])
    expect(await stream.since(mark)).toEqual([])

    // 새로고침 reads the overview, the ledger's week and the period on show.
    const refreshed = Date.now()
    await page.getByRole("button", { name: "새로고침" }).click()
    await settle(page)
    expect(traffic.apiRequests(refreshed).map(pathOf).sort()).toEqual(
      [AUDIT_BUCKETS_PATH, AUDIT_BUCKETS_PATH, OVERVIEW_PATH].sort()
    )
  })

  test("after 새로고침, a period read before is read once again when chosen", async ({
    page,
    lane,
    traffic,
  }) => {
    const first = page.waitForRequest(isBuckets)
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    const weekly = bounds(await first)
    await expectChartWindow(page, weekly)
    const day = presetOf("24h")
    const second = page.waitForRequest(isBuckets)
    await periodButton(page, day.label).click()
    await expectChartWindow(page, bounds(await second))
    // Back on 7일, read once already: 24시간 is read and not on show.
    await periodButton(page, presetOf(OVERVIEW_DEFAULT_PRESET).label).click()
    await expectChartWindow(page, weekly)

    // 새로고침 drops it, so 24시간 is read once again, and that read is drawn.
    const refreshed = Date.now()
    await page.getByRole("button", { name: "새로고침" }).click()
    // It reads the overview and 7일, the one period on show; 24시간 is only dropped.
    await expect
      .poll(() => traffic.apiRequests(refreshed).map(pathOf).sort())
      .toEqual([AUDIT_BUCKETS_PATH, OVERVIEW_PATH].sort())
    const since =
      Math.max(...traffic.apiRequests(refreshed).map(({ at }) => at)) + 1
    await periodButton(page, day.label).click()
    await expect
      .poll(() => traffic.apiRequests(since).map(pathOf))
      .toEqual([AUDIT_BUCKETS_PATH])
    await settle(page)
    const reads = traffic.apiRequests(since)
    expect(reads.map(pathOf)).toEqual([AUDIT_BUCKETS_PATH])
    await expectChartWindow(page, bounds(reads[0]))
  })

  test("the arrows read the chart bucket by bucket", async ({ page, lane }) => {
    const read = page.waitForRequest(isBuckets)
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    const window = bounds(await read)
    const buckets = new Map(
      countedBuckets(window).map((bucket) => [bucket.start, bucket])
    )
    const plot = page.getByTestId("activity-plot")
    const tooltip = page.getByTestId("activity-tooltip")
    // The pointer is left where sign-in clicked, which the chart may now be under.
    await page.mouse.move(0, 0)
    await plot.focus()
    await expect(tooltip).toHaveCount(0)
    // The focus ring is drawn at the plot's edge: no axis label may stand across it.
    const edge = (await plot.boundingBox())!
    const labels = await plot
      .locator("[data-tick], [data-label]")
      .evaluateAll((all) =>
        all.map((label) => ({
          text: label.textContent,
          box: label.getBoundingClientRect().toJSON() as DOMRect,
        }))
      )
    expect(labels.length).toBeGreaterThan(0)
    expect(
      labels.filter(
        ({ box }) =>
          box.left < edge.x ||
          box.top < edge.y ||
          box.right > edge.x + edge.width ||
          box.bottom > edge.y + edge.height
      )
    ).toEqual([])

    const starts = await plot
      .locator("[data-column]")
      .evaluateAll((columns) =>
        columns.map((column) => column.getAttribute("data-column") ?? "")
      )
    const expectRead = async (index: number) => {
      const start = starts[index]
      const { reads, changes } = buckets.get(
        Date.parse(start) / MS_PER_SECOND
      ) ?? { reads: 0, changes: 0 }
      const end = starts[index + 1] ?? window.until
      await expect(tooltip).toContainText(`읽기 ${reads} · 변경 ${changes}`)
      await expect(plot.getByRole("status")).toHaveText(
        `${kstTimestamp(start)} ~ ${kstTimestamp(end)} ${DISPLAY_TIME_ZONE_TAG}, 읽기 ${reads}건, 변경 ${changes}건`
      )
      // Whole inside the window, at either end.
      const box = (await tooltip.boundingBox())!
      const outer = (await page.getByTestId("activity-chart").boundingBox())!
      expect(box.x).toBeGreaterThanOrEqual(outer.x)
      expect(box.x + box.width).toBeLessThanOrEqual(outer.x + outer.width + 1)
    }
    await page.keyboard.press("End")
    await expectRead(starts.length - 1)
    await page.keyboard.press("ArrowLeft")
    await expectRead(starts.length - 2)
    await page.keyboard.press("Home")
    await expectRead(0)
    // Every bucket, so one with reads and one with changes are read too.
    for (let index = 1; index < starts.length; index++) {
      await page.keyboard.press("ArrowRight")
      await expectRead(index)
    }
    await page.keyboard.press("Escape")
    await expect(tooltip).toHaveCount(0)
  })

  // The form is the 감사 screen's too (period-picker.tsx): both screens are held to it.
  for (const screen of ["#/overview", "#/audit"]) {
    test(`직접 지정's fields and button stay level and as wide while one field is refused (${screen})`, async ({
      page,
      lane,
    }) => {
      await signIn(page, lane.keyedUrl, "alice", screen)
      await periodButton(page, "직접 지정").click()
      const form = page.getByRole("form", { name: "직접 지정 기간" })
      const until = page.getByLabel("until")
      const apply = form.getByRole("button", { name: "기간 적용" })
      const widths = () =>
        Promise.all(
          [page.getByLabel("since"), until].map(
            async (field) => (await field.boundingBox())!.width
          )
        )
      const before = await widths()
      // Five digits of year: the browser keeps it, the range check refuses it.
      await page.getByLabel("since").fill("20261-01-01T00:00")
      await apply.click()
      await expect(form.getByRole("alert")).toHaveCount(1)
      await expect(page.getByLabel("since")).toHaveAttribute(
        "aria-invalid",
        "true"
      )
      const [since, other, button] = await Promise.all(
        [page.getByLabel("since"), until, apply].map(
          async (control) => (await control.boundingBox())!
        )
      )
      for (const box of [other, button]) {
        expect(box.y).toBeCloseTo(since.y, 0)
        expect(box.height).toBeCloseTo(since.height, 0)
      }
      // The message wraps under the input; it does not widen either field.
      const after = await widths()
      after.forEach((width, i) => expect(width).toBeCloseTo(before[i], 0))
    })
  }

  test("with no chart drawn, the latest replicated event is still shown", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    await expect(page.getByTestId("activity-chart")).toBeVisible()
    // 직접 지정 with since left empty: no chart, and nothing is asked for one.
    await periodButton(page, "직접 지정").click()
    await page.getByRole("button", { name: "기간 적용" }).click()
    const card = page.getByTestId("activity")
    await expect(card.getByTestId("activity-hidden")).toBeVisible()
    await expect(card.getByTestId("activity-chart")).toHaveCount(0)
    const [newest] = pgRows(
      "select to_json(max(occurred_at)) #>> '{}' from vault_audit.audit_events"
    )
    await expectLatestReplicated(card, newest)
  })

  test("with the chart's read refused, the latest replicated event is still shown", async ({
    page,
    lane,
    auditLock,
  }) => {
    // Waiting out the backend's statement timeout is most of this test.
    test.slow()
    const first = page.waitForRequest(isBuckets)
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    await expectChartWindow(page, bounds(await first))
    await expect(page.getByTestId("series-keyless")).toBeVisible()
    // Read before the hold: a PostgreSQL read under it would stall this process.
    const [newest] = pgRows(
      "select to_json(max(occurred_at)) #>> '{}' from vault_audit.audit_events"
    )
    await auditLock.hold()
    const refused = page.waitForResponse(
      (response) => pathOf(response) === AUDIT_BUCKETS_PATH,
      { timeout: REFUSED_WITHIN_MS }
    )
    await periodButton(page, presetOf("24h").label).click()
    const response = await refused
    expect(response.status()).toBe(503)
    expect((await response.json()).error).toBe("audit_query_timeout")
    const card = page.getByTestId("activity")
    await expect(
      card.locator('[data-error-code="audit_query_timeout"]')
    ).toBeVisible()
    await expect(card.getByTestId("activity-chart")).toHaveCount(0)
    await expectLatestReplicated(card, newest)
    // The ledger's 7일 read stays as it was drawn.
    await expect(page.getByTestId("series-keyless")).toBeVisible()
    await auditLock.release()
  })

  test("the latest events leave out what this app looked up to draw itself", async ({
    page,
    lane,
  }) => {
    // The newest row: this app's refused inspect. Only its lookups that went through are
    // left out, so it is listed (the lane's seed has no refusal by this app).
    const refusal = "overview-recent-refusal"
    const refusedPath = "e2e/overview/REFUSED"
    pgExec(
      "insert into vault_audit.audit_events (stream_entry_id, event_type, occurred_at, secret_path, " +
        "provenance, operation, actor, outcome, is_lifecycle) values " +
        `('${refusal}', 'permission_denied', now(), '${refusedPath}', '${ADMIN_PROVENANCE}', ` +
        "'inspect', 'alice', 'denied', false)"
    )
    try {
      await signIn(page, lane.keyedUrl, "alice", "#/overview")
      const card = page.getByTestId("recent-events")
      const latest = (where: string) =>
        pgRows(
          "select event_type, coalesce(secret_path, '') from vault_audit.audit_events " +
            `where ${where} order by occurred_at desc, stream_entry_id desc limit ${RECENT_EVENTS_LIMIT}`
        )
      const operations = ADMIN_LOOKUP_OPERATIONS.map(
        (name) => `'${name}'`
      ).join(", ")
      const lookups =
        `event_type = 'read_access' and provenance = '${ADMIN_PROVENANCE}' ` +
        `and operation in (${operations})`
      const wanted = latest(`(${lookups}) is not true`)
      expect(wanted).toHaveLength(RECENT_EVENTS_LIMIT)
      expect(wanted[0]).toBe(`permission_denied|${refusedPath}`)
      // The lookups would be among them, so leaving them in would show.
      expect(latest("true")).not.toEqual(wanted)
      const events = card.locator("li[data-event]")
      await expect(events).toHaveCount(RECENT_EVENTS_LIMIT)
      for (const [index, row] of wanted.entries()) {
        const [type, path] = row.split("|")
        await expect(events.nth(index)).toHaveAttribute("data-event", type)
        await expect(events.nth(index)).toContainText(path)
      }
      await expect(
        card.getByRole("link", { name: "감사에서 보기" })
      ).toHaveAttribute("href", "#/audit")
    } finally {
      pgExec(
        `delete from vault_audit.audit_events where stream_entry_id = '${refusal}'`
      )
    }
  })

  for (const colorScheme of ["light", "dark"] as const) {
    test(`the chart's table, its tooltip and 직접 지정 pass WCAG 2 A/AA (${colorScheme})`, async ({
      page,
      lane,
    }) => {
      await page.emulateMedia({ colorScheme })
      await signIn(page, lane.keyedUrl, "alice", "#/overview")
      await page.getByRole("button", { name: "표로 보기" }).click()
      await periodButton(page, "직접 지정").click()
      await page.getByRole("button", { name: "기간 적용" }).focus()
      await page.getByTestId("activity-plot").focus()
      await page.keyboard.press("End")
      await expect(page.getByTestId("activity-tooltip")).toBeVisible()
      await settle(page)
      await expectAccessible(
        page,
        `overview with all of it open (${colorScheme})`
      )
    })
  }

  // layout.spec.ts checks every screen at every width in both schemes at first open; here,
  // the overview's other periods, each once its read is drawn.
  for (const colorScheme of ["light", "dark"] as const) {
    test(`the overview fits ${WIDTHS[0]} px at first open, on 24시간 and on 직접 지정 (${colorScheme})`, async ({
      page,
      lane,
    }) => {
      await page.setViewportSize({ width: WIDTHS[0], height: HEIGHT })
      await page.emulateMedia({ colorScheme })
      const first = page.waitForRequest(isBuckets)
      await signIn(page, lane.keyedUrl, "alice", "#/overview")
      await expectChartWindow(page, bounds(await first))
      await expectPageFits(page, `overview first open (${colorScheme})`)

      const second = page.waitForRequest(isBuckets)
      await periodButton(page, presetOf("24h").label).click()
      await expectChartWindow(page, bounds(await second))
      await expectPageFits(page, `overview on 24시간 (${colorScheme})`)

      // 직접 지정: 12 hours, typed in KST.
      const until = Math.floor(Date.now() / MS_PER_MINUTE) * MS_PER_MINUTE
      const from = until - 12 * 60 * MS_PER_MINUTE
      await periodButton(page, "직접 지정").click()
      await page.getByLabel("since").fill(kstInputValue(from))
      await page.getByLabel("until").fill(kstInputValue(until))
      const third = page.waitForRequest(isBuckets)
      await page.getByRole("button", { name: "기간 적용" }).click()
      await expectChartWindow(page, bounds(await third))
      await expectPageFits(page, `overview on 직접 지정 (${colorScheme})`)
    })
  }
})
