import type { Page, Request } from "@playwright/test"

import {
  ACCESS_RETENTION_DAYS,
  ADMIN_PROVENANCE,
  AUDIT_BUCKETS_PATH,
  AUDIT_PATH,
  AUDIT_PRESETS,
  DISPLAY_TIME_ZONE,
  DISPLAY_TIME_ZONE_LABEL,
  DISPLAY_TIME_ZONE_TAG,
  LEDGER_SERIES_PRESET,
  ROTATION_AGE_WARN_DAYS,
} from "../src/lib/constants.ts"
import { expectAccessible } from "./accessibility.ts"
import {
  apiSignIn,
  apiWrite,
  expect,
  pgExec,
  pgRows,
  settle,
  signIn,
  test,
  uniquePath,
  uniqueValue,
  type Written,
} from "./fixtures.ts"

// The charts (#107) are read from PostgreSQL only: every figure on them is checked against
// PostgreSQL's own count, and the vault stream is checked to move by exactly the screen's
// own read — the overview's list and inspects — and by nothing the charts add.

const MS_PER_HOUR = 3_600_000
const MS_PER_DAY = 24 * MS_PER_HOUR
const SECONDS_PER_HOUR = 3600
const MIN_SEGMENT_CONTRAST = 3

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

/** The instant as formatTimestamp shows it: in KST, whatever the browser's zone. */
function shownAs(iso: string): string {
  return new Intl.DateTimeFormat("ko-KR", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZone: DISPLAY_TIME_ZONE,
  }).format(new Date(iso))
}

/** An instant as a datetime-local value: its KST wall clock, to the minute. */
function kstInput(epochMs: number): string {
  return new Intl.DateTimeFormat("sv-SE", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: DISPLAY_TIME_ZONE,
  })
    .format(epochMs)
    .replace(" ", "T")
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
        `\\(${DISPLAY_TIME_ZONE_LABEL}\\) 성공 \\d+건, 실패 \\d+건, 이 구간으로 좁히기$`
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
      `가장 최근 복제된 이벤트 ${shownAs(newest)} ${DISPLAY_TIME_ZONE_TAG}`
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
    const since = kstInput(Date.now() - 100 * MS_PER_DAY)
    await page
      .getByRole("group", { name: "기간" })
      .getByRole("button", { name: "직접 지정" })
      .click()
    await page.getByLabel("since").fill(since)
    const counted = page.waitForRequest(isBuckets)
    await page.getByRole("button", { name: "기간 적용" }).click()
    await counted
    await expect(page.getByTestId("retention-boundary")).toContainText(
      `${DISPLAY_TIME_ZONE_TAG} — 이 앞은 평문 보기·lifecycle 행만 남음 (access ${ACCESS_RETENTION_DAYS}일 보존)`
    )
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
      for (const name of ["시작", "끝"]) {
        await expect(
          page.getByRole("columnheader", {
            name: `${name} (${DISPLAY_TIME_ZONE_LABEL})`,
            exact: true,
          })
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
    const hour = /(\d{2}):00:00$/.exec(shownAs(bound))?.[1]
    expect(hour, `${bound} → ${shownAs(bound)}`).toBeDefined()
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
  test("sorts the inventory by the activation instant, paths with none last", async ({
    page,
    lane,
  }) => {
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    // Two activated paths and one never activated, whatever other specs left in the lane.
    for (const name of ["AGED_FIRST", "AGED_SECOND"]) {
      await apiWrite(
        bob,
        uniquePath("wmah-charts", name),
        uniqueValue("age-on"),
        true
      )
    }
    await apiWrite(
      bob,
      uniquePath("wmah-charts", "NEVER_ACTIVE"),
      uniqueValue("age-none"),
      false
    )
    await bob.context.dispose()
    await signIn(page, lane.keyedUrl, "alice", "#/inventory")
    const head = page.getByRole("columnheader", { name: "활성 후 경과일" })
    const order = async () =>
      await page
        .locator("tr[data-path]")
        .evaluateAll((rows) =>
          rows.map((row) => row.getAttribute("data-activated-at") ?? "")
        )
    /** The same rows, the stamped ones in `direction` of their instant, then the rest. */
    const expectSorted = (rows: string[], direction: 1 | -1) => {
      expect([...rows].sort()).toEqual([...unsorted].sort())
      const stamped = rows.filter((at) => at !== "")
      expect(rows.slice(stamped.length).every((at) => at === "")).toBe(true)
      stamped.slice(1).forEach((at, index) => {
        const step = direction * (Date.parse(at) - Date.parse(stamped[index]))
        expect(step, `${stamped[index]} then ${at}`).toBeGreaterThanOrEqual(0)
      })
    }
    await expect(head).toHaveAttribute("aria-sort", "none")
    const unsorted = await order()
    expect(unsorted.filter((at) => at !== "").length).toBeGreaterThan(1)
    expect(unsorted).toContain("")

    // Descending age: the oldest activation first.
    await head.getByRole("button").click()
    await expect(head).toHaveAttribute("aria-sort", "descending")
    expectSorted(await order(), 1)
    await head.getByRole("button").click()
    await expect(head).toHaveAttribute("aria-sort", "ascending")
    expectSorted(await order(), -1)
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
    const row = page.locator(`tr[data-path="${path}"]`)
    await expect(row).toContainText("0일")
    await expect(row.locator('[data-status="warning"]')).toHaveCount(0)
    await expect(row.getByTestId("rotation-age-bar")).toHaveCSS(
      "background-color",
      await tokenColor(page, "--chart-1")
    )
  })
})
