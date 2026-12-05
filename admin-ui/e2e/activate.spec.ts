import { SEED_PATHS, SEED_REVEAL_REASON } from "./seed.ts"
import {
  apiSignIn,
  apiWrite,
  expect,
  expectAdminEvent,
  settle,
  signIn,
  test,
  uniquePath,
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

  test("each version says what it is to the path, and each switch names its target", async ({
    page,
    lane,
  }) => {
    // v1, v2, v3 activated in turn, then v4 written without activation.
    const states = uniquePath("wmah-version-states")
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    const [v1, v2, v3, v4] = [
      await apiWrite(bob, states, uniqueValue("v1"), true),
      await apiWrite(bob, states, uniqueValue("v2"), true),
      await apiWrite(bob, states, uniqueValue("v3"), true),
      await apiWrite(bob, states, uniqueValue("v4"), false),
    ]
    await bob.context.dispose()

    await signIn(page, lane.keyedUrl, "alice", `#/secrets/${states}`)
    const expected = [
      { written: v1, state: "past", label: "이전" },
      { written: v2, state: "previous", label: "직전 활성" },
      { written: v3, state: "active", label: "활성" },
      { written: v4, state: "pending", label: "대기" },
    ]
    for (const { written, state, label } of expected) {
      const row = page.locator(`tr[data-version="${written.version}"]`)
      await expect(row).toHaveAttribute("data-version-state", state)
      await expect(row.locator(`[data-status="${state}"]`)).toHaveText(label)
    }
    // A switch back to an older version is a rollback, to a newer one an activation; the
    // button says which, and to what — in its text, not only its name.
    for (const written of [v1, v2]) {
      await expect(
        page.getByRole("button", { name: `${written.version}로 롤백` })
      ).toHaveText(`${written.version}로 롤백`)
    }
    await expect(
      page.getByRole("button", { name: `${v4.version} 활성화` })
    ).toHaveText(`${v4.version} 활성화`)
    // The active version offers no switch.
    await expect(
      page
        .locator(`tr[data-version="${v3.version}"]`)
        .getByRole("button", { name: /롤백|활성화/ })
    ).toHaveCount(0)

    // The activation dialog, like the rollback one below: focus on 취소, and a confirm
    // button that names the result.
    await page.getByRole("button", { name: `${v4.version} 활성화` }).click()
    const dialog = page.getByRole("alertdialog", { name: "버전 활성화" })
    await expect(dialog.getByRole("button", { name: "취소" })).toBeFocused()
    await expect(
      dialog.getByRole("button", { name: `${v4.version} 활성화` })
    ).toBeVisible()
    await expect(dialog.getByRole("button", { name: "확인" })).toHaveCount(0)
    await page.keyboard.press("Escape")
    await expect(dialog).toBeHidden()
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
    await page.getByRole("button", { name: `${older.version}로 롤백` }).click()
    const dialog = page.getByRole("alertdialog", { name: "버전 롤백" })
    await expect(dialog).toBeVisible()
    // A switch is decided deliberately: the dialog opens on 취소, and its confirm button
    // says what happens to which version.
    await expect(dialog.getByRole("button", { name: "취소" })).toBeFocused()
    await expect(
      dialog.getByRole("button", { name: `${older.version}로 롤백` })
    ).toBeVisible()
    await expect(dialog.getByRole("button", { name: "확인" })).toHaveCount(0)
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
    await page.getByRole("button", { name: `${older.version}로 롤백` }).click()
    await expect(dialog).toBeVisible()
    await dialog
      .getByRole("button", { name: `${older.version}로 롤백` })
      .click()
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
