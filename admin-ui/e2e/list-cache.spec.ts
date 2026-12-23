import type { Page } from "@playwright/test"

import {
  AUDIT_PATH_SERIES_PATH,
  INVENTORY_PATH,
  OVERVIEW_PATH,
} from "../src/lib/constants.ts"
import {
  apiSignIn,
  apiWrite,
  expandGroupOf,
  expect,
  expectAdminEvent,
  groupKeyOf,
  settle,
  signIn,
  test,
  uniquePath,
  uniqueValue,
  type AuditStream,
  type Traffic,
  type Written,
} from "./fixtures.ts"

// kv#73: one read of the overview or the inventory is a list event plus an inspect per
// path, so each is read once per session and then only on 새로고침 or after a change made
// in this UI. A secret's detail, one inspect, is read on every entry. Judged by the audit
// stream; the state checks after a change are made without pressing 새로고침. The
// inventory's 7일 활동 (PostgreSQL only, so not in the stream) keeps the same cadence,
// judged by the requests the browser sent.

const toActivate = uniquePath("wmah-cache", "ACTIVATE")
const toSwitchOff = uniquePath("wmah-cache", "SWITCH_OFF")
const detailPath = uniquePath("wmah-cache", "DETAIL")
let inactive: Written
let active: Written

// The cue that the lists may lag a change made elsewhere (overview and inventory headers).
const LAG_NOTICE = "다른 운영자나 CLI 의 변경은 새로고침해야 보입니다"

// Longer than TanStack Query's default gcTime in the browser (five minutes, query-core
// removable.js), after which a query no component observes is dropped from the cache.
const PAST_DEFAULT_GC_TIME_MS = 6 * 60 * 1000

/** Exactly one list read: a `list` and an `inspect` for every path, all as alice. */
async function expectOneListRead(stream: AuditStream, mark: string) {
  const events = await stream.since(mark)
  const paths = await stream.paths()
  expect(
    events.filter((event) => event.fields.operation === "list")
  ).toHaveLength(1)
  expect(
    events
      .filter((event) => event.fields.operation === "inspect")
      .map((event) => event.fields.secret_path)
      .sort()
  ).toEqual([...paths].sort())
  expect(events).toHaveLength(1 + paths.length)
  for (const event of events) expectAdminEvent(event, "alice")
}

/** How many path-series reads the browser sent since `since`. */
function pathSeriesReads(traffic: Traffic, since: number): number {
  return traffic
    .apiRequests(since)
    .filter(
      (request) => new URL(request.url).pathname === AUDIT_PATH_SERIES_PATH
    ).length
}

/** Opens the inventory from the menu and waits for its 7일 활동 read, which must succeed:
 * an errored series is not read again on the next entry (views/inventory.tsx). */
async function enterInventory(page: Page) {
  const series = page.waitForResponse(
    (response) => new URL(response.url()).pathname === AUDIT_PATH_SERIES_PATH
  )
  await go(page, "인벤토리")
  expect((await series).status()).toBe(200)
}

async function go(page: Page, nav: string) {
  await page.getByRole("link", { name: nav, exact: true }).click()
}

async function figure(page: Page, kpi: string): Promise<number> {
  const locator = page.locator(`[data-kpi="${kpi}"]`)
  await expect(locator).toBeVisible()
  return Number(await locator.textContent())
}

test.describe("list reads are kept for the session", () => {
  test.beforeAll(async ({ lane }) => {
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    inactive = await apiWrite(bob, toActivate, uniqueValue("activate"), false)
    active = await apiWrite(bob, toSwitchOff, uniqueValue("switch-off"), true)
    await apiWrite(bob, detailPath, uniqueValue("detail"), true)
    await bob.context.dispose()
  })

  const screens = [
    {
      name: "overview",
      nav: "개요",
      api: OVERVIEW_PATH,
      ready: '[data-kpi="secrets"]',
      pathSeriesReads: 0,
    },
    {
      name: "inventory",
      nav: "인벤토리",
      api: INVENTORY_PATH,
      ready: '[data-testid="inventory-count"]',
      // Its 7일 활동, read with it.
      pathSeriesReads: 1,
    },
  ]

  for (const screen of screens) {
    test(`${screen.name}: read on first entry and on 새로고침, never on re-entry`, async ({
      page,
      lane,
      stream,
      traffic,
    }) => {
      // Signed in on the write screen, which reads nothing, so the first entry stands alone.
      await signIn(page, lane.keyedUrl, "alice", "#/write")
      await settle(page)
      let mark = await stream.mark()
      let since = Date.now()
      await go(page, screen.nav)
      await expect(page.locator(screen.ready)).toBeVisible()
      await settle(page)
      await expectOneListRead(stream, mark)
      expect(pathSeriesReads(traffic, since), "first entry").toBe(
        screen.pathSeriesReads
      )
      await expect(page.getByText(LAG_NOTICE)).toBeVisible()

      // Away and back: the list from the first read is shown, and nothing is read.
      mark = await stream.mark()
      since = Date.now()
      await go(page, "새 시크릿")
      await expect(
        page.getByRole("heading", { name: "새 시크릿 쓰기" })
      ).toBeVisible()
      await go(page, screen.nav)
      await expect(page.locator(screen.ready)).toBeVisible()
      await settle(page)
      expect(await stream.since(mark)).toEqual([])
      expect(pathSeriesReads(traffic, since), "re-entry").toBe(0)

      // 새로고침 reads it again, in full.
      mark = await stream.mark()
      since = Date.now()
      const refreshed = page.waitForResponse(
        (response) => new URL(response.url()).pathname === screen.api
      )
      await page.getByRole("button", { name: "새로고침" }).click()
      expect((await refreshed).status()).toBe(200)
      await settle(page)
      await expectOneListRead(stream, mark)
      expect(pathSeriesReads(traffic, since), "새로고침").toBe(
        screen.pathSeriesReads
      )
    })

    test(`${screen.name}: still kept after the default cache lifetime away from it`, async ({
      page,
      lane,
      stream,
      traffic,
    }) => {
      // PR #97 review R1: with the default gcTime the list was dropped five minutes after
      // its screen was left, and the next entry read it again. Nothing else observes it
      // meanwhile — the write screen reads nothing and the closed palette observes nothing.
      await page.clock.install()
      await signIn(page, lane.keyedUrl, "alice", "#/write")
      await go(page, screen.nav)
      await expect(page.locator(screen.ready)).toBeVisible()
      await go(page, "새 시크릿")
      await expect(
        page.getByRole("heading", { name: "새 시크릿 쓰기" })
      ).toBeVisible()
      await settle(page)
      const mark = await stream.mark()
      const since = Date.now()

      await page.clock.fastForward(PAST_DEFAULT_GC_TIME_MS)
      await go(page, screen.nav)
      await expect(page.locator(screen.ready)).toBeVisible()
      await settle(page)
      expect(await stream.since(mark)).toEqual([])
      expect(pathSeriesReads(traffic, since)).toBe(0)
    })
  }

  test("the palette's own inventory read is kept for the session too", async ({
    page,
    lane,
    stream,
    traffic,
  }) => {
    // The palette observes the inventory only while it is open, so a read it made first is
    // kept by the same session-long options rather than by a component staying mounted.
    await page.clock.install()
    await signIn(page, lane.keyedUrl, "alice", "#/write")
    await settle(page)
    let mark = await stream.mark()
    const palette = page.getByRole("dialog", { name: "경로 검색" })
    const option = palette.getByRole("option", { name: detailPath })
    await page.keyboard.press("Control+K")
    await expect(option).toBeVisible()
    await settle(page)
    await expectOneListRead(stream, mark)
    await page.keyboard.press("Escape")
    await expect(palette).toBeHidden()
    await settle(page)

    mark = await stream.mark()
    await page.clock.fastForward(PAST_DEFAULT_GC_TIME_MS)
    await page.keyboard.press("Control+K")
    await expect(option).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(palette).toBeHidden()
    // The palette reads the inventory alone, never its 7일 활동.
    expect(pathSeriesReads(traffic, 0), "the palette").toBe(0)
    // …and it is the inventory screen's list as well; the screen's first entry reads its
    // 7일 활동, once.
    const since = Date.now()
    await go(page, "인벤토리")
    await expandGroupOf(page, detailPath)
    await settle(page)
    expect(await stream.since(mark)).toEqual([])
    expect(pathSeriesReads(traffic, since), "the screen").toBe(1)
  })

  test("a write in this UI shows on both lists at their next entry", async ({
    page,
    lane,
    traffic,
  }) => {
    const path = uniquePath("wmah-cache", "WRITTEN")
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    const secrets = await figure(page, "secrets")
    await enterInventory(page)
    await expect(page.getByTestId("inventory-count")).toBeVisible()
    // Not listed yet. A path row is drawn only once its group is opened, so this is told
    // by the group's row: the path's env is its own.
    await expect(
      page.locator(`tr[data-group="${groupKeyOf(path)}"]`)
    ).toHaveCount(0)

    await go(page, "새 시크릿")
    const [env, service, name] = path.split("/")
    await page.getByLabel("env").fill(env)
    await page.getByLabel("service").fill(service)
    await page.getByLabel("secret name").fill(name)
    await page.getByLabel("값").fill(uniqueValue("written"))
    await page.getByRole("button", { name: "저장" }).click()
    await expect(page.getByTestId("write-result")).toContainText("저장됨")

    const since = Date.now()
    await go(page, "인벤토리")
    await expandGroupOf(page, path)
    await expect(page.locator(`tr[data-path="${path}"]`)).toContainText(
      "활성 버전 없음"
    )
    // Its 7일 활동 is read again with it.
    await settle(page)
    expect(pathSeriesReads(traffic, since)).toBe(1)
    await go(page, "개요")
    await expect(page.locator('[data-kpi="secrets"]')).toHaveText(
      String(secrets + 1)
    )
  })

  test("an activation in this UI shows on both lists at their next entry", async ({
    page,
    lane,
    traffic,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    const withoutActive = await figure(page, "without-active")
    await enterInventory(page)
    await expandGroupOf(page, toActivate)
    const row = page.locator(`tr[data-path="${toActivate}"]`)
    await expect(row).toContainText("활성 버전 없음")

    await row.getByRole("link").click()
    await page
      .getByRole("button", { name: `활성화 · ${inactive.version}` })
      .click()
    const dialog = page.getByRole("alertdialog", { name: "버전 활성화" })
    await dialog
      .getByRole("button", { name: `${inactive.version} 활성화` })
      .click()
    await expect(dialog).toBeHidden()
    await expect(page.locator("tr[data-active=true]")).toHaveAttribute(
      "data-version",
      inactive.version
    )

    // Its group is still open: the open groups outlive the screen.
    const since = Date.now()
    await go(page, "인벤토리")
    await expect(row).toBeVisible()
    // 활성, without the version's ID: the inventory leaves it to the secret's page (#126).
    await expect(row.locator('[data-status="active"]')).toHaveText("활성")
    await expect(row).not.toContainText(inactive.version)
    await settle(page)
    expect(pathSeriesReads(traffic, since)).toBe(1)
    await go(page, "개요")
    await expect(page.locator('[data-kpi="without-active"]')).toHaveText(
      String(withoutActive - 1)
    )
  })

  test("a switch-off in this UI shows on both lists at their next entry", async ({
    page,
    lane,
    traffic,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    const withoutActive = await figure(page, "without-active")
    await enterInventory(page)
    await expandGroupOf(page, toSwitchOff)
    const row = page.locator(`tr[data-path="${toSwitchOff}"]`)
    // 활성, without the version's ID: the inventory leaves it to the secret's page (#126).
    await expect(row.locator('[data-status="active"]')).toHaveText("활성")
    await expect(row).not.toContainText(active.version)

    await row.getByRole("link").click()
    await page.getByRole("button", { name: "끄기", exact: true }).click()
    const dialog = page.getByRole("alertdialog", { name: "경로 끄기" })
    await dialog.getByRole("button", { name: "경로 끄기" }).click()
    await expect(dialog).toBeHidden()
    await expect(page.locator("tr[data-active=true]")).toHaveCount(0)

    const since = Date.now()
    await go(page, "인벤토리")
    await expect(row).toBeVisible()
    await expect(row).toContainText("활성 버전 없음")
    await settle(page)
    expect(pathSeriesReads(traffic, since)).toBe(1)
    await go(page, "개요")
    await expect(page.locator('[data-kpi="without-active"]')).toHaveText(
      String(withoutActive + 1)
    )
  })

  test("a secret's detail is read on every entry, one inspect each time", async ({
    page,
    lane,
    stream,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/inventory")
    await expandGroupOf(page, detailPath)
    const row = page.locator(`tr[data-path="${detailPath}"]`)

    for (const entry of ["first", "second"]) {
      await settle(page)
      const mark = await stream.mark()
      await row.getByRole("link").click()
      await expect(page.locator("tr[data-active=true]")).toBeVisible()
      await settle(page)
      expect(
        (await stream.since(mark)).map((event) => [
          event.fields.operation,
          event.fields.secret_path,
        ]),
        `${entry} entry`
      ).toEqual([["inspect", detailPath]])
      // Opened once: its group is still open on every return.
      await go(page, "인벤토리")
      await expect(row).toBeVisible()
    }
  })
})
