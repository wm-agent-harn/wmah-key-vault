import type { Page } from "@playwright/test"

import { AUDIT_PATH } from "../src/lib/constants.ts"
import {
  apiSignIn,
  apiWrite,
  expect,
  settle,
  signIn,
  test,
  uniquePath,
  uniqueValue,
} from "./fixtures.ts"

// Every read the UI makes is an audit event, so the UI must not read on its own. Each
// screen is loaded, then the window loses and regains focus every way a browser reports
// it, the network drops and returns, and an hour passes on the page's clock — and the
// audit stream must not grow. The control at the end shows the same measurement does
// see a read when one happens.

const path = uniquePath("wmah-refresh")
const HOUR = "01:00:00"

async function blurAndRefocus(page: Page) {
  // A real tab switch, which Chromium reports to the page as hidden → visible…
  const other = await page.context().newPage()
  await other.bringToFront()
  await page.bringToFront()
  await other.close()
  // …and the events themselves, in case the headless tab switch did not flip visibility.
  await page.evaluate(() => {
    const setVisibility = (state: DocumentVisibilityState) => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => state,
      })
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => state === "hidden",
      })
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }))
    }
    setVisibility("hidden")
    window.dispatchEvent(new Event("blur"))
    window.dispatchEvent(new Event("offline"))
    setVisibility("visible")
    window.dispatchEvent(new Event("focus"))
    window.dispatchEvent(new Event("online"))
  })
}

test.describe("no automatic re-reads", () => {
  test.beforeAll(async ({ lane }) => {
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    await apiWrite(bob, path, uniqueValue("refresh"), true)
    await bob.context.dispose()
  })

  const screens = [
    { name: "overview", hash: "#/overview", ready: '[data-kpi="secrets"]' },
    {
      name: "inventory",
      hash: "#/inventory",
      ready: `tr[data-path="${path}"]`,
    },
    {
      name: "secret detail",
      hash: `#/secrets/${path}`,
      ready: "tr[data-active=true]",
    },
  ]

  for (const screen of screens) {
    test(`${screen.name}: focus changes, reconnects and an hour of idling read nothing`, async ({
      page,
      lane,
      stream,
      traffic,
    }) => {
      await page.clock.install()
      await signIn(page, lane.keyedUrl, "alice", screen.hash)
      await expect(page.locator(screen.ready)).toBeVisible()
      await settle(page)
      const before = await stream.length()
      const since = Date.now()

      await blurAndRefocus(page)
      await page.clock.fastForward(HOUR)
      await blurAndRefocus(page)
      await settle(page)

      expect(
        traffic
          .apiRequests(since)
          .map((request) => `${request.method} ${request.url}`)
      ).toEqual([])
      expect(await stream.length()).toBe(before)

      // Control: an explicit refresh is a read, and this measurement sees it.
      await page.getByRole("button", { name: "새로고침" }).first().click()
      await expect.poll(() => stream.length()).toBeGreaterThan(before)
    })
  }

  test("audit: focus changes, reconnects and an hour of idling search nothing; each 새로고침 is one PostgreSQL read", async ({
    page,
    lane,
    stream,
    traffic,
  }) => {
    await page.clock.install()
    await signIn(page, lane.keyedUrl, "alice", "#/audit")
    await expect(page.getByTestId("audit-row-count")).toBeVisible()
    await settle(page)
    const before = await stream.length()
    const since = Date.now()

    // The window was resolved when the screen opened; an hour later it is still that one.
    await blurAndRefocus(page)
    await page.clock.fastForward(HOUR)
    await blurAndRefocus(page)
    await settle(page)
    expect(
      traffic
        .apiRequests(since)
        .map((request) => `${request.method} ${request.url}`)
    ).toEqual([])
    expect(await stream.length()).toBe(before)

    // Control: 새로고침 searches again — the table's own path only, so a request under
    // it (another endpoint) is never counted as a table read — and the vault stream,
    // which an audit search does not touch, stays where it was. Twice, without moving the
    // clock: the second press finds the window unchanged and re-reads it in place.
    const searches = () =>
      traffic
        .apiRequests(since)
        .filter((request) => new URL(request.url).pathname === AUDIT_PATH)
    const refresh = page.getByRole("button", { name: "새로고침" })
    for (const expected of [1, 2]) {
      await refresh.click()
      await expect.poll(() => searches().length).toBe(expected)
      await expect(refresh).toBeEnabled()
    }
    await settle(page)
    expect(searches()).toHaveLength(2)
    expect(traffic.apiRequests(since)).toHaveLength(2)
    expect(await stream.length()).toBe(before)
  })
})
