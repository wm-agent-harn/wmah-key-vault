import type { Response } from "@playwright/test"

import { BASE_PATH } from "../src/lib/constants.ts"
import { expect, settle, signIn, test, type Traffic } from "./fixtures.ts"

// How the built UI reaches the browser: what is fetched before the first screen, what only
// when it is needed, and what the backend says about each file (app.py _ui_app).

const PAGE = `${BASE_PATH}/`
const HASHED = `${BASE_PATH}/assets/`

function scripts(traffic: Traffic): string[] {
  return traffic.requests
    .map((request) => new URL(request.url).pathname)
    .filter((path) => path.startsWith(HASHED) && path.endsWith(".js"))
}

test("the page is asked for again each time; its hashed files are kept, gzipped but for fonts", async ({
  page,
  lane,
}) => {
  const served = new Map<string, Response>()
  page.on("response", (response) => {
    const path = new URL(response.url()).pathname
    if (path === PAGE || path.startsWith(HASHED)) served.set(path, response)
  })
  await signIn(page, lane.keyedUrl, "alice", "#/inventory")
  await settle(page)

  const kinds = { page: 0, text: 0, font: 0 }
  for (const [path, response] of served) {
    expect(response.status(), path).toBe(200)
    const kept = await response.headerValue("cache-control")
    const encoding = await response.headerValue("content-encoding")
    if (path === PAGE) {
      kinds.page++
      expect(kept, path).toBe("no-cache")
      continue
    }
    expect(kept, path).toContain("immutable")
    if (path.endsWith(".woff2")) {
      kinds.font++
      expect(encoding, path).toBeNull()
    } else if ((await response.body()).length >= 1_000) {
      kinds.text++
      expect(encoding, path).toBe("gzip")
    }
  }
  // Each rule above met at least one file of the real build.
  expect(kinds.page).toBe(1)
  expect(kinds.text).toBeGreaterThan(0)
  expect(kinds.font).toBeGreaterThan(0)
})

test("the palette's code is fetched when it is first opened, and once", async ({
  page,
  lane,
  traffic,
}) => {
  await signIn(page, lane.keyedUrl, "alice", "#/inventory")
  await settle(page)
  const firstLoad = scripts(traffic)
  const palette = page.getByRole("dialog", { name: "경로 검색" })

  await page.keyboard.press("Control+K")
  await expect(palette).toBeVisible()
  const opened = scripts(traffic)
  expect(opened.length - firstLoad.length).toBe(1)

  await page.keyboard.press("Escape")
  await expect(palette).toBeHidden()
  await page.keyboard.press("Control+K")
  await expect(palette).toBeVisible()
  await settle(page)
  expect(scripts(traffic)).toEqual(opened)
})

test("a palette that cannot be fetched says so, leaves the screen up and opens after a reload", async ({
  page,
  context,
  lane,
}) => {
  await signIn(page, lane.keyedUrl, "alice", "#/inventory")
  const heading = page.getByRole("heading", { name: "인벤토리" })
  await expect(heading).toBeVisible()
  await settle(page)
  const opener = page.getByRole("button", { name: /경로 검색/ })
  const palette = page.getByRole("dialog", { name: "경로 검색" })
  const alert = page
    .getByRole("alert")
    .filter({ hasText: "경로 검색을 불러오지 못했습니다" })

  await context.setOffline(true)
  await opener.click()
  await expect(alert).toBeVisible()
  await expect(palette).toHaveCount(0)
  await expect(heading).toBeVisible()

  // What the alert asks for.
  await context.setOffline(false)
  await page.reload()
  await opener.click()
  await expect(palette).toBeVisible()
  await expect(
    palette.getByRole("combobox", { name: "시크릿 경로 검색" })
  ).toBeFocused()
  await expect(alert).toHaveCount(0)
})
