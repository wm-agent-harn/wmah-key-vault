import type { Page } from "@playwright/test"

import {
  ADMIN_PROVENANCE,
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
let written: Written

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
  })
})
