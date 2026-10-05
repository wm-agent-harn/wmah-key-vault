import { SEED_PATHS, SEED_REVEAL_REASON } from "./seed.ts"
import {
  apiSignIn,
  apiWrite,
  expect,
  expectAdminEvent,
  settle,
  signIn,
  test,
  uniqueValue,
  type Written,
} from "./fixtures.ts"

// The demo path is the one secret that also has seeded PostgreSQL audit rows.
const path = SEED_PATHS.demo
let older: Written
let newer: Written

test.describe("secret detail and activation", () => {
  test.beforeAll(async ({ lane }) => {
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    older = await apiWrite(bob, path, uniqueValue("older"), false)
    newer = await apiWrite(bob, path, uniqueValue("newer"), true)
    await bob.context.dispose()
  })

  test("shows the versions, the active one, and this path's recent audit", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", `#/secrets/${path}`)
    await expect(
      page.locator(`tr[data-version="${newer.version}"]`)
    ).toHaveAttribute("data-active", "true")
    await expect(
      page.locator(`tr[data-version="${older.version}"]`)
    ).toHaveAttribute("data-active", "false")
    const recent = page.getByTestId("secret-recent-audit")
    // Seeded PostgreSQL rows for this path, including a reveal with its reason and a CLI
    // keyless read, highlighted apart from this app's own keyless read.
    await expect(recent).toContainText(SEED_REVEAL_REASON)
    await expect(recent.locator('tr[data-entry-id="s-cli-2"]')).toHaveAttribute(
      "data-keyless",
      "keyless"
    )
    await expect(recent.locator('tr[data-entry-id="s-adm-2"]')).toHaveAttribute(
      "data-keyless",
      "keyless-admin"
    )
  })

  test("a rollback is confirmed as current → target, and cancelling changes nothing", async ({
    page,
    lane,
    stream,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", `#/secrets/${path}`)
    await expect(
      page.locator(`tr[data-version="${newer.version}"]`)
    ).toHaveAttribute("data-active", "true")
    await settle(page)

    // Cancel, by keyboard: nothing is activated.
    let mark = await stream.mark()
    await page.getByRole("button", { name: `${older.version} 롤백` }).click()
    const dialog = page.getByRole("alertdialog", { name: "버전 롤백" })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByTestId("activate-current")).toHaveText(
      newer.version
    )
    await expect(dialog.getByTestId("activate-target")).toHaveText(
      older.version
    )
    await page.keyboard.press("Escape")
    await expect(dialog).toBeHidden()
    await settle(page)
    expect(await stream.since(mark)).toEqual([])

    // Confirm: exactly one activation, recorded as alice through this app.
    mark = await stream.mark()
    await page.getByRole("button", { name: `${older.version} 롤백` }).click()
    await expect(dialog).toBeVisible()
    await dialog.getByRole("button", { name: "롤백 확인" }).click()
    await expect(dialog).toBeHidden()
    await expect(
      page.locator(`tr[data-version="${older.version}"]`)
    ).toHaveAttribute("data-active", "true")
    await settle(page)

    const events = await stream.since(mark)
    const activations = events.filter(
      (event) => event.fields.event_type === "secret_activate"
    )
    expect(activations).toHaveLength(1)
    const [activation] = activations
    expectAdminEvent(activation, "alice")
    expect(activation.fields.secret_path).toBe(path)
    expect(activation.fields.version).toBe(older.version)
    expect(activation.fields.prior_active_version).toBe(newer.version)
    // Everything else in the window is the detail page re-reading after the change.
    for (const event of events.filter((event) => event !== activation)) {
      expect(event.fields.operation).toBe("inspect")
      expectAdminEvent(event, "alice")
    }
  })
})
