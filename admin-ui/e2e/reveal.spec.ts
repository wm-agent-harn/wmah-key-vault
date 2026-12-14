import type { Page } from "@playwright/test"

import {
  ADMIN_PROVENANCE,
  JSON_MEDIA_TYPE,
  REVEAL_AUTO_HIDE_SECONDS,
} from "../src/lib/constants.ts"
import {
  apiSignIn,
  apiWrite,
  expect,
  settle,
  signIn,
  test,
  uniquePath,
  uniqueValue,
  type Written,
} from "./fixtures.ts"
import { cliWrite } from "./infra.ts"

const path = uniquePath("wmah-reveal")
const value = uniqueValue("reveal")
const otherValue = uniqueValue("reveal-other")
let written: Written
let other: Written

// The backend's refusal when a reveal cannot be recorded (src/wm_runtime_vault/admin/app.py,
// `reveal`). The late-failure test answers with it in the browser, as kv#73 specifies: the
// request never reaches the backend, so nothing is revealed or recorded.
const AUDIT_UNAVAILABLE = {
  status: 503,
  contentType: JSON_MEDIA_TYPE,
  body: JSON.stringify({
    error: "audit_unavailable",
    message: "the reveal could not be recorded, so nothing was disclosed",
  }),
}

/** Everywhere a browser could keep the value after it is hidden. */
async function traces(page: Page): Promise<string> {
  const stores = await page.evaluate(async () => ({
    local: { ...localStorage },
    session: { ...sessionStorage },
    indexedDb: (await indexedDB.databases()).map((database) => database.name),
    caches: await caches.keys(),
    history: history.state,
  }))
  return [await page.content(), page.url(), JSON.stringify(stores)].join("\n")
}

/** A version's reveal panel: the row it opens under, labelled with that version. */
function panel(page: Page, version: string) {
  return page.getByRole("region", { name: `평문 보기 · ${version}` })
}

/** Opens `version`'s row (a reveal opens inside the versions table, not in a dialog). */
async function expand(page: Page, version: string) {
  const toggle = page.getByRole("button", { name: `${version} 평문 보기` })
  await toggle.click()
  await expect(toggle).toHaveAttribute("aria-expanded", "true")
  const region = panel(page, version)
  await expect(region).toBeVisible()
  await expect(toggle).toHaveAttribute(
    "aria-controls",
    (await region.getAttribute("id")) ?? ""
  )
  return region
}

async function openReveal(page: Page, lane: { keyedUrl: string }) {
  await signIn(page, lane.keyedUrl, "alice", `#/secrets/${path}`)
  return await expand(page, written.version)
}

test.describe("reveal", () => {
  test.beforeAll(async ({ lane }) => {
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    written = await apiWrite(bob, path, value, true)
    other = await apiWrite(bob, path, otherValue, false)
    await bob.context.dispose()
  })

  test.use({ permissions: ["clipboard-read", "clipboard-write"] })

  test("one reveal is one audit entry, and after the auto-hide the value is nowhere", async ({
    page,
    lane,
    stream,
    traffic,
  }) => {
    await page.clock.install()
    const region = await openReveal(page, lane)
    // The reason field takes focus as the row opens.
    await expect(region.getByLabel("사유")).toBeFocused()
    const reason = `E2E-${Date.now()} checking the reveal path`
    const submit = region.getByRole("button", { name: "평문 보기" })

    // No reason, no request.
    await expect(submit).toBeDisabled()
    await region.getByLabel("사유").fill("   ")
    await expect(submit).toBeDisabled()
    await region.getByLabel("사유").fill(reason)
    await settle(page)
    const mark = await stream.mark()
    await submit.click()

    const shown = region.getByTestId("revealed-value")
    await expect(shown).toHaveText(value)
    await region.getByRole("button", { name: "복사" }).click()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      value
    )

    // Exactly one event: the reveal, with who, why and from where.
    const events = await stream.since(mark)
    expect(events).toHaveLength(1)
    expect(events[0].fields).toMatchObject({
      event_type: "read_access",
      operation: "reveal",
      outcome: "authorized",
      actor: "alice",
      reason,
      provenance: ADMIN_PROVENANCE,
      secret_path: path,
      version: written.version,
      can_decrypt: "true",
      is_active_read: "true",
    })

    await page.clock.fastForward(REVEAL_AUTO_HIDE_SECONDS * 1000)
    await expect(region.getByTestId("reveal-hidden")).toBeVisible()
    await expect(shown).toHaveCount(0)
    expect(await traces(page)).not.toContain(value)
    expect(traffic.console.join("\n")).not.toContain(value)
    expect(
      traffic.requests.map((request) => request.url).join("\n")
    ).not.toContain(value)

    // Nothing re-read while the value was on screen or after it went.
    await settle(page)
    expect(await stream.since(mark)).toHaveLength(1)
  })

  test("collapsing the row drops the value at once", async ({
    page,
    lane,
    stream,
  }) => {
    const region = await openReveal(page, lane)
    await region.getByLabel("사유").fill("E2E closing early")
    const mark = await stream.mark()
    await region.getByRole("button", { name: "평문 보기" }).click()
    await expect(region.getByTestId("revealed-value")).toHaveText(value)
    await page.keyboard.press("Escape")
    await expect(region).toBeHidden()
    await expect(page.locator("tr[data-reveal-row]")).toHaveCount(0)
    // Focus goes back to the row's toggle, which says the row is closed.
    const toggle = page.getByRole("button", {
      name: `${written.version} 평문 보기`,
    })
    await expect(toggle).toBeFocused()
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(await traces(page)).not.toContain(value)
    await settle(page)
    expect(await stream.since(mark)).toHaveLength(1)

    // Opening a row — here the other version's — starts from the reason form: the
    // collapsed row kept nothing (review 1R: no test pinned that Escape drops the value).
    const next = await expand(page, other.version)
    await expect(next.getByTestId("revealed-value")).toHaveCount(0)
    await expect(next.getByLabel("사유")).toBeVisible()
    // One row open at a time: opening another closes the first.
    await expect(page.locator("tr[data-reveal-row]")).toHaveCount(1)
    await expect(page.locator("tr[data-reveal-row]")).toHaveAttribute(
      "data-reveal-row",
      other.version
    )
    // 닫기 closes it the same way.
    await next.getByRole("button", { name: "닫기" }).click()
    await expect(next).toBeHidden()
    await expect(
      page.getByRole("button", { name: `${other.version} 평문 보기` })
    ).toBeFocused()
    expect(await traces(page)).not.toContain(value)
  })

  test("an answer that arrives after the row collapsed is dropped, not shown under the next version", async ({
    page,
    lane,
    stream,
  }) => {
    const region = await openReveal(page, lane)
    await region.getByLabel("사유").fill("E2E slow reveal")
    // The real backend answers (and records the authorization); the browser only gets
    // the answer once the row has been collapsed and another version's row opened.
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let delivered!: () => void
    const answered = new Promise<void>((resolve) => {
      delivered = resolve
    })
    const revealRoute = `**/secrets/${path}/reveal`
    await page.route(revealRoute, async (route) => {
      const response = await route.fetch()
      await held
      await route.fulfill({ response })
      delivered()
    })
    const mark = await stream.mark()
    await region.getByRole("button", { name: "평문 보기" }).click()
    await expect.poll(async () => (await stream.since(mark)).length).toBe(1)

    await page.keyboard.press("Escape")
    await expect(region).toBeHidden()
    const next = await expand(page, other.version)
    release()
    await answered
    await settle(page)

    await expect(page.getByTestId("revealed-value")).toHaveCount(0)
    await expect(next.getByLabel("사유")).toBeVisible()
    expect(await traces(page)).not.toContain(value)
    // The server did authorize and record the first reveal — the drop is client-side.
    const events = await stream.since(mark)
    expect(events).toHaveLength(1)
    expect(events[0].fields).toMatchObject({
      operation: "reveal",
      version: written.version,
    })
    await page.unroute(revealRoute)

    // Control: the other version's own reveal, unheld, shows its own value.
    await next.getByLabel("사유").fill("E2E control reveal")
    await next.getByRole("button", { name: "평문 보기" }).click()
    await expect(next.getByTestId("revealed-value")).toHaveText(otherValue)
  })

  test("a failure that arrives after the row collapsed is dropped, not shown under the next version", async ({
    page,
    lane,
    stream,
  }) => {
    // The test above with a refusal for the answer (review G3). Like it, this pins that
    // the panel unmounts on collapse, so the late answer lands nowhere; the panel's
    // `generation` check is a second line that a collapse does not reach (a navigation
    // does: the A → B → A test below pins it).
    const region = await openReveal(page, lane)
    await region.getByLabel("사유").fill("E2E slow refusal")
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let requested!: () => void
    const arrived = new Promise<void>((resolve) => {
      requested = resolve
    })
    let delivered!: () => void
    const answered = new Promise<void>((resolve) => {
      delivered = resolve
    })
    const revealRoute = `**/secrets/${path}/reveal`
    await page.route(revealRoute, async (route) => {
      requested()
      await held
      await route.fulfill(AUDIT_UNAVAILABLE)
      delivered()
    })
    const mark = await stream.mark()
    await region.getByRole("button", { name: "평문 보기" }).click()
    await arrived

    await page.keyboard.press("Escape")
    await expect(region).toBeHidden()
    const next = await expand(page, other.version)
    release()
    await answered
    await settle(page)

    const refusal = page.locator('[data-error-code="audit_unavailable"]')
    await expect(refusal).toHaveCount(0)
    await expect(next.getByLabel("사유")).toBeVisible()
    expect(await stream.since(mark)).toHaveLength(0)
    await page.unroute(revealRoute)

    // Control: the same refusal, unheld, is shown — in the row that asked for it.
    await page.route(revealRoute, (route) => route.fulfill(AUDIT_UNAVAILABLE))
    await next.getByLabel("사유").fill("E2E control refusal")
    await next.getByRole("button", { name: "평문 보기" }).click()
    await expect(
      next.locator('[data-error-code="audit_unavailable"]')
    ).toContainText("값을 보여주지 않았습니다")
    await page.unroute(revealRoute)
  })

  test("an answer still on its way when the operator goes away and back (A → B → A) is dropped, and the form asks again", async ({
    page,
    lane,
    stream,
  }) => {
    const region = await openReveal(page, lane)
    await region
      .getByLabel("사유")
      .fill("E2E reveal across a superseded navigation")
    // The real backend answers (and records the authorization); the browser only gets
    // the answer once the operator has navigated away and back.
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let delivered!: () => void
    const answered = new Promise<void>((resolve) => {
      delivered = resolve
    })
    const revealRoute = `**/secrets/${path}/reveal`
    await page.route(revealRoute, async (route) => {
      const response = await route.fetch()
      await held
      await route.fulfill({ response })
      delivered()
    })
    const mark = await stream.mark()
    const show = region.getByRole("button", { name: "평문 보기" })
    await show.click()
    await expect.poll(async () => (await stream.since(mark)).length).toBe(1)

    // Away and back in one task: both hashchange events find the hash back where it was,
    // so the route never changes and this panel stays mounted.
    await page.evaluate((away) => {
      const back = window.location.hash
      window.location.hash = away
      window.location.hash = back
    }, "#/inventory")
    await expect(show).toBeEnabled()
    release()
    await answered
    await settle(page)

    await expect(page.getByTestId("revealed-value")).toHaveCount(0)
    await expect(region.getByLabel("사유")).toBeVisible()
    expect(await traces(page)).not.toContain(value)
    // The server did authorize and record the reveal — the drop is client-side.
    expect(await stream.since(mark)).toHaveLength(1)
    await page.unroute(revealRoute)

    // Control: the same panel asked again, unheld, shows the value.
    await show.click()
    await expect(region.getByTestId("revealed-value")).toHaveText(value)
  })

  test("a revealed value does not follow the operator to another path with a version of the same name", async ({
    page,
    lane,
  }) => {
    // Two paths, each with a version named v1 (only the CLI can choose a name). Without
    // the per-route remount (App.tsx), path B's row v1 would be the same open row, and
    // the same panel, as path A's.
    const pathA = uniquePath("wmah-reveal-a")
    const pathB = uniquePath("wmah-reveal-b")
    const valueA = uniqueValue("reveal-a")
    cliWrite(lane, pathA, "v1", valueA)
    cliWrite(lane, pathB, "v1", uniqueValue("reveal-b"))
    const goTo = async (hash: string) => {
      await page.evaluate((next) => {
        window.location.hash = next
      }, hash)
    }

    // B is read first, so its detail is cached when the operator comes back to it.
    await signIn(page, lane.keyedUrl, "alice", `#/secrets/${pathB}`)
    await expect(page.locator('tr[data-version="v1"]')).toBeVisible()
    await goTo(`#/secrets/${pathA}`)
    await expect(page.getByRole("heading", { name: pathA })).toBeVisible()
    const shownOnA = await expand(page, "v1")
    await shownOnA.getByLabel("사유").fill("E2E reveal before leaving the path")
    await shownOnA.getByRole("button", { name: "평문 보기" }).click()
    await expect(shownOnA.getByTestId("revealed-value")).toHaveText(valueA)

    // In place, as a link or the palette would: same page, another route.
    await goTo(`#/secrets/${pathB}`)
    await expect(page.getByRole("heading", { name: pathB })).toBeVisible()
    await expect(page.locator('tr[data-version="v1"]')).toBeVisible()
    await expect(page.getByTestId("reveal-shown")).toHaveCount(0)
    await expect(page.locator("tr[data-reveal-row]")).toHaveCount(0)
    await expect(
      page.getByRole("button", { name: "v1 평문 보기" })
    ).toHaveAttribute("aria-expanded", "false")
    expect(await traces(page)).not.toContain(valueA)
  })
})
