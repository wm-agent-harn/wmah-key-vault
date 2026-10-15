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

async function openReveal(page: Page, lane: { keyedUrl: string }) {
  await signIn(page, lane.keyedUrl, "alice", `#/secrets/${path}`)
  await page
    .getByRole("button", { name: `${written.version} 평문 보기` })
    .click()
  const dialog = page.getByRole("dialog", { name: "평문 보기" })
  await expect(dialog).toBeVisible()
  return dialog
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
    const dialog = await openReveal(page, lane)
    const reason = `E2E-${Date.now()} checking the reveal path`
    const submit = dialog.getByRole("button", { name: "평문 보기" })

    // No reason, no request.
    await expect(submit).toBeDisabled()
    await dialog.getByLabel("사유").fill("   ")
    await expect(submit).toBeDisabled()
    await dialog.getByLabel("사유").fill(reason)
    await settle(page)
    const mark = await stream.mark()
    await submit.click()

    const shown = dialog.getByTestId("revealed-value")
    await expect(shown).toHaveText(value)
    await dialog.getByRole("button", { name: "복사" }).click()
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
    await expect(dialog.getByTestId("reveal-hidden")).toBeVisible()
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

  test("closing the dialog drops the value at once", async ({
    page,
    lane,
    stream,
  }) => {
    const dialog = await openReveal(page, lane)
    await dialog.getByLabel("사유").fill("E2E closing early")
    const mark = await stream.mark()
    await dialog.getByRole("button", { name: "평문 보기" }).click()
    await expect(dialog.getByTestId("revealed-value")).toHaveText(value)
    await page.keyboard.press("Escape")
    await expect(dialog).toBeHidden()
    expect(await traces(page)).not.toContain(value)
    await settle(page)
    expect(await stream.since(mark)).toHaveLength(1)

    // Reopening — here for the other version — starts from the reason form: the closed
    // dialog kept nothing (review 1R: no test pinned that Escape drops the value).
    await page
      .getByRole("button", { name: `${other.version} 평문 보기` })
      .click()
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText(other.version)
    await expect(dialog.getByTestId("revealed-value")).toHaveCount(0)
    await expect(dialog.getByLabel("사유")).toBeVisible()
    expect(await traces(page)).not.toContain(value)
  })

  test("an answer that arrives after the dialog closed is dropped, not shown under the next version", async ({
    page,
    lane,
    stream,
  }) => {
    const dialog = await openReveal(page, lane)
    await dialog.getByLabel("사유").fill("E2E slow reveal")
    // The real backend answers (and records the authorization); the browser only gets
    // the answer once the dialog has been closed and reopened on another version.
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
    await dialog.getByRole("button", { name: "평문 보기" }).click()
    await expect.poll(async () => (await stream.since(mark)).length).toBe(1)

    await page.keyboard.press("Escape")
    await expect(dialog).toBeHidden()
    await page
      .getByRole("button", { name: `${other.version} 평문 보기` })
      .click()
    await expect(dialog).toContainText(other.version)
    release()
    await answered
    await settle(page)

    await expect(dialog.getByTestId("revealed-value")).toHaveCount(0)
    await expect(dialog.getByLabel("사유")).toBeVisible()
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
    await dialog.getByLabel("사유").fill("E2E control reveal")
    await dialog.getByRole("button", { name: "평문 보기" }).click()
    await expect(dialog.getByTestId("revealed-value")).toHaveText(otherValue)
  })

  test("a failure that arrives after the dialog closed is dropped, not shown under the next version", async ({
    page,
    lane,
    stream,
  }) => {
    // The test above with a refusal for the answer (review G3: the failure path's own
    // generation check was not pinned).
    const dialog = await openReveal(page, lane)
    await dialog.getByLabel("사유").fill("E2E slow refusal")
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
    await dialog.getByRole("button", { name: "평문 보기" }).click()
    await arrived

    await page.keyboard.press("Escape")
    await expect(dialog).toBeHidden()
    await page
      .getByRole("button", { name: `${other.version} 평문 보기` })
      .click()
    await expect(dialog).toContainText(other.version)
    release()
    await answered
    await settle(page)

    const refusal = dialog.locator('[data-error-code="audit_unavailable"]')
    await expect(refusal).toHaveCount(0)
    await expect(dialog.getByLabel("사유")).toBeVisible()
    expect(await stream.since(mark)).toHaveLength(0)
    await page.unroute(revealRoute)

    // Control: the same refusal, unheld, is shown — in the dialog that asked for it.
    await page.route(revealRoute, (route) => route.fulfill(AUDIT_UNAVAILABLE))
    await dialog.getByLabel("사유").fill("E2E control refusal")
    await dialog.getByRole("button", { name: "평문 보기" }).click()
    await expect(refusal).toContainText("값을 보여주지 않았습니다")
    await expect(dialog).toContainText(other.version)
    await page.unroute(revealRoute)
  })
})
