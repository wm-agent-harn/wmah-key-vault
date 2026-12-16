import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import type { Page, Response } from "@playwright/test"

import { BASE_PATH, SECRETS_PATH } from "../src/lib/constants.ts"
import { pageJs } from "../src/lib/dist-rules.ts"
import {
  expect,
  settle,
  signIn,
  test,
  uniquePath,
  type Traffic,
} from "./fixtures.ts"
import { UI_DIST } from "./lane.ts"

// How the built UI reaches the browser: what is fetched before the first screen, what only
// when it is needed, and what the backend says about each file (app.py _ui_app).

const PAGE = `${BASE_PATH}/`
const HASHED = `${BASE_PATH}/assets/`

function scripts(traffic: Traffic): string[] {
  return traffic.requests
    .map((request) => new URL(request.url).pathname)
    .filter((path) => path.startsWith(HASHED) && path.endsWith(".js"))
}

function pathSearch(page: Page) {
  const dialog = page.getByRole("dialog", { name: "경로 검색" })
  return {
    dialog,
    search: dialog.getByRole("combobox", { name: "시크릿 경로 검색" }),
  }
}

/** Holds the path search's chunk until released; it then comes from the real backend. */
async function holdPathSearch(page: Page) {
  let release!: () => void
  const held = new Promise<void>((done) => {
    release = done
  })
  await page.route(
    (url) => url.pathname.startsWith(`${HASHED}command-palette-`),
    async (route) => {
      await held
      await route.continue()
    }
  )
  return { release }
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

test("before the first screen the browser fetches the JS the page names and no more", async ({
  page,
  lane,
  traffic,
}) => {
  // What the build's first-load budget counts (src/lib/dist-rules.ts): an import() run at
  // the start would be fetched here and be missing there.
  const files = [
    {
      path: "index.html",
      bytes: 0,
      gzipBytes: 0,
      text: await readFile(resolve(UI_DIST, "index.html"), "utf8"),
    },
  ]
  await signIn(page, lane.keyedUrl, "alice")
  for (const name of ["인벤토리", "감사"]) {
    await page.getByRole("link", { name, exact: true }).click()
    await expect(page.getByRole("heading", { name, exact: true })).toBeVisible()
  }
  await settle(page)
  expect(scripts(traffic).sort()).toEqual(pageJs(files).sort())
})

test("the path search is fetched when it is first opened, and once", async ({
  page,
  lane,
  traffic,
}) => {
  await signIn(page, lane.keyedUrl, "alice", "#/inventory")
  await settle(page)
  const firstLoad = scripts(traffic)
  const opener = page.getByRole("button", { name: /경로 검색/ })
  const { dialog, search } = pathSearch(page)

  await opener.click()
  await expect(search).toBeFocused()
  const opened = scripts(traffic)
  expect(opened.length - firstLoad.length).toBe(1)

  // Opened again with its content there from the start, the focus still goes both ways.
  for (let again = 0; again < 2; again++) {
    await page.keyboard.press("Escape")
    await expect(dialog).toBeHidden()
    await expect(opener).toBeFocused()
    await page.keyboard.press("Enter")
    await expect(search).toBeFocused()
  }
  await settle(page)
  expect(scripts(traffic)).toEqual(opened)
})

// The first open on a slow connection. A key typed for the search must never reach the
// field behind it: on the write screen that is the secret's value, shown as dots.
test("while the path search is fetched, no key reaches the secret being written", async ({
  page,
  lane,
  traffic,
}) => {
  await signIn(page, lane.keyedUrl, "alice", "#/write")
  const value = page.getByLabel("값")
  const path = uniquePath("wmah-delivery")
  const [env, service, name] = path.split("/")
  await page.getByLabel("env").fill(env)
  await page.getByLabel("service").fill(service)
  await page.getByLabel("secret name").fill(name)
  await value.fill("right-value")
  await value.focus()
  const { dialog, search } = pathSearch(page)

  const fetched = await holdPathSearch(page)
  await page.keyboard.press("Control+K")
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText("경로 검색 여는 중")).toBeVisible()
  await expect(value).not.toBeFocused()
  await page.keyboard.type("API_TOKEN")
  await page.keyboard.press("Enter")
  await expect(value).toHaveValue("right-value")

  // Escape gives the field back, and the search does not come up over it later.
  await page.keyboard.press("Escape")
  await expect(dialog).toBeHidden()
  await expect(value).toBeFocused()
  fetched.release()
  await settle(page)
  await page.keyboard.type("-typed-on")
  await expect(value).toHaveValue("right-value-typed-on")
  await expect(dialog).toHaveCount(0)

  // Fetched by now: it opens with its search focused, and closing it returns to the field it
  // was opened from this time, not the one before.
  for (const field of [value, page.getByLabel("service")]) {
    await field.focus()
    await page.keyboard.press("Control+K")
    await expect(search).toBeFocused()
    await page.keyboard.press("Escape")
    await expect(dialog).toBeHidden()
    await expect(field).toBeFocused()
  }
  expect(
    traffic.requests.filter(
      (request) =>
        request.method === "POST" &&
        new URL(request.url).pathname === SECRETS_PATH
    )
  ).toEqual([])
})

test("a search box that comes late takes the focus, and closing returns it", async ({
  page,
  lane,
}) => {
  await signIn(page, lane.keyedUrl, "alice", "#/inventory")
  const opener = page.getByRole("button", { name: /경로 검색/ })
  const { dialog, search } = pathSearch(page)
  const fetched = await holdPathSearch(page)
  await opener.click()
  await expect(dialog.getByText("경로 검색 여는 중")).toBeVisible()
  await settle(page)
  fetched.release()
  await expect(search).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(dialog).toBeHidden()
  await expect(opener).toBeFocused()
})

test("a path search that cannot be fetched says so in its dialog, and opens after a reload", async ({
  page,
  context,
  lane,
}) => {
  await signIn(page, lane.keyedUrl, "alice", "#/inventory")
  const heading = page.getByRole("heading", { name: "인벤토리" })
  await expect(heading).toBeVisible()
  await settle(page)
  const opener = page.getByRole("button", { name: /경로 검색/ })
  const { dialog, search } = pathSearch(page)

  await context.setOffline(true)
  await opener.click()
  await expect(dialog.getByRole("alert")).toContainText(
    "경로 검색을 불러오지 못했습니다"
  )
  // Closed, it leaves the screen as it was.
  await page.keyboard.press("Escape")
  await expect(dialog).toBeHidden()
  await expect(heading).toBeVisible()
  await expect(page.getByRole("alert")).toHaveCount(0)

  // What the alert asks for.
  await context.setOffline(false)
  await page.reload()
  await opener.click()
  await expect(search).toBeFocused()
})
