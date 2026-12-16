import { SEED_PATHS, SEED_REVEAL_REASON } from "./seed.ts"
import {
  apiSignIn,
  apiWrite,
  expect,
  expectAdminEvent,
  settle,
  signIn,
  test,
  traceDialogWhileClosing,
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
    // A switch back to an older version is a rollback, to a newer one an activation. The
    // button's text says which; its name starts with that text and adds to what. The version stays out of the text
    // so the row's actions fit one line at 1280 (#112 item 10): the row's 버전 cell shows it.
    for (const written of [v1, v2]) {
      const row = page.locator(`tr[data-version="${written.version}"]`)
      await expect(
        row.getByRole("button", { name: `롤백 · ${written.version}` })
      ).toHaveText("롤백")
    }
    await expect(
      page
        .locator(`tr[data-version="${v4.version}"]`)
        .getByRole("button", { name: `활성화 · ${v4.version}` })
    ).toHaveText("활성화")
    // The active version offers no switch.
    await expect(
      page
        .locator(`tr[data-version="${v3.version}"]`)
        .getByRole("button", { name: /롤백|활성화/ })
    ).toHaveCount(0)

    // The activation dialog, like the rollback one below: focus on 취소, and a confirm
    // button that names the result.
    await page.getByRole("button", { name: `활성화 · ${v4.version}` }).click()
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
    await page.getByRole("button", { name: `롤백 · ${older.version}` }).click()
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
    // ... and when the switch applies: at each consumer's next start.
    const applies = `이 경로를 읽는 소비자는 다음에 기동할 때부터 ${older.version} 버전을 받습니다. 이미 실행 중인 프로세스와 manifest 에서 version: 또는 selector: 로 고정한 바인딩은 바뀌지 않습니다.`
    await expect(dialog.getByTestId("activate-applies")).toHaveText(applies)
    // While it closes, it keeps saying what it was about: no text empties, and the
    // title stays 롤백 (the page clears its target as the popup starts to animate out).
    const closed = await traceDialogWhileClosing(page, [
      '[data-slot="alert-dialog-title"]',
      '[data-testid="activate-path"]',
      '[data-testid="activate-current"]',
      '[data-testid="activate-target"]',
      '[data-testid="activate-applies"]',
    ])
    await page.keyboard.press("Escape")
    await expect(dialog).toBeHidden()
    const samples = await closed()
    expect(samples.some((sample) => sample.closing)).toBe(true)
    for (const sample of samples) {
      expect(sample.texts).toEqual([
        "버전 롤백",
        path,
        newer.version,
        older.version,
        applies,
      ])
    }
    await settle(page)
    expect(await stream.since(mark)).toEqual([])

    // Confirm: exactly one activation, recorded as alice through this app.
    mark = await stream.mark()
    await page.getByRole("button", { name: `롤백 · ${older.version}` }).click()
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

  test("an own secret's switch says it applies when the app restarts", async ({
    page,
    lane,
  }) => {
    const own = uniquePath("wmah-vault-admin", "E2E_OWN_ACTIVATE")
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    await apiWrite(bob, own, uniqueValue("own-first"), true)
    const pending = await apiWrite(bob, own, uniqueValue("own-second"), false)
    await bob.context.dispose()

    await signIn(page, lane.keyedUrl, "alice", `#/secrets/${own}`)
    await page
      .getByRole("button", { name: `활성화 · ${pending.version}`, exact: true })
      .click()
    const dialog = page.getByRole("alertdialog", { name: "버전 활성화" })
    await expect(dialog).toContainText(
      "관리 앱 자신의 시크릿입니다. 앱을 재시작해야 적용됩니다."
    )
    // Its consumer is the app itself, so the consumer-start line is not shown.
    await expect(dialog.getByTestId("activate-applies")).toHaveCount(0)
    await page.keyboard.press("Escape")
    await expect(dialog).toBeHidden()
  })
})
