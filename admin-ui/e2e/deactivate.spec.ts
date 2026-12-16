import { PROD_ENV } from "../src/lib/constants.ts"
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

// Switching a path off (kv#90): its activation pointer goes, its versions stay, and the
// page shows the path as having no active version — judged by the audit stream.

const path = uniquePath("wmah-deactivate")
// The app's own secrets: the service segment is what makes them so.
const own = uniquePath("wmah-vault-admin", "E2E_OWN_DEACTIVATE")
// A prod path (the env segment is PROD_ENV), its service the unique part.
const prod = `${PROD_ENV}/${uniquePath("x").split("/")[0]}/TOKEN`
const TYPE_THE_PATH = "확인하려면 경로를 그대로 입력하세요"
let written: Written
let prodWritten: Written

test.describe("switching a path off", () => {
  test.beforeAll(async ({ lane }) => {
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    written = await apiWrite(bob, path, uniqueValue("deactivate"), true)
    await apiWrite(bob, own, uniqueValue("own"), true)
    prodWritten = await apiWrite(bob, prod, uniqueValue("prod"), true)
    await bob.context.dispose()
  })

  test("cancelling changes nothing; confirming leaves the path with no active version", async ({
    page,
    lane,
    stream,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", `#/secrets/${path}`)
    const row = page.locator(`tr[data-version="${written.version}"]`)
    await expect(row).toHaveAttribute("data-active", "true")
    await settle(page)

    // Cancel: nothing is switched off.
    let mark = await stream.mark()
    await page.getByRole("button", { name: "끄기", exact: true }).click()
    const dialog = page.getByRole("alertdialog", { name: "경로 끄기" })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByTestId("deactivate-current")).toHaveText(
      written.version
    )
    await expect(dialog.getByTestId("deactivate-warning")).toHaveText(
      "이 경로를 읽는 잡은 다음 실행부터 실패합니다. 이미 돌고 있는 프로세스는 값을 그대로 갖고 있습니다."
    )
    // Focus opens on 취소; the confirm button says what it does. Not a prod path: nothing
    // to type.
    await expect(dialog.getByRole("button", { name: "취소" })).toBeFocused()
    await expect(dialog.getByRole("button", { name: "확인" })).toHaveCount(0)
    await expect(dialog.getByTestId("deactivate-confirm-path")).toHaveCount(0)
    // While it closes, it keeps naming the path and version it was about.
    const closed = await traceDialogWhileClosing(page, [
      '[data-slot="alert-dialog-title"]',
      '[data-testid="deactivate-path"]',
      '[data-testid="deactivate-current"]',
    ])
    await dialog.getByRole("button", { name: "취소" }).click()
    await expect(dialog).toBeHidden()
    const samples = await closed()
    expect(samples.some((sample) => sample.closing)).toBe(true)
    for (const sample of samples) {
      expect(sample.texts).toEqual(["경로 끄기", path, written.version])
    }
    await settle(page)
    expect(await stream.since(mark)).toEqual([])
    await expect(row).toHaveAttribute("data-active", "true")
    await expect(page.getByText("활성 버전 없음")).toHaveCount(0)

    // Confirm: exactly one deactivation, recorded as alice through this app.
    mark = await stream.mark()
    await page.getByRole("button", { name: "끄기", exact: true }).click()
    await expect(dialog).toBeVisible()
    await dialog.getByRole("button", { name: "경로 끄기" }).click()
    await expect(dialog).toBeHidden()
    await expect(page.getByText("활성 버전 없음")).toBeVisible()
    await expect(row).toHaveAttribute("data-active", "false")
    // Turning it back on is the ordinary activation, offered on the version again.
    await expect(
      page.getByRole("button", { name: `활성화 · ${written.version}` })
    ).toBeVisible()
    await expect(
      page.getByRole("button", { name: "끄기", exact: true })
    ).toHaveCount(0)
    await settle(page)

    const events = await stream.since(mark)
    const deactivations = events.filter(
      (event) => event.fields.event_type === "secret_deactivate"
    )
    expect(deactivations).toHaveLength(1)
    const [deactivation] = deactivations
    expectAdminEvent(deactivation, "alice")
    expect(deactivation.fields.secret_path).toBe(path)
    expect(deactivation.fields.prior_active_version).toBe(written.version)
    // Everything else in the window is the detail page re-reading after the change.
    for (const event of events.filter((event) => event !== deactivation)) {
      expect(event.fields.operation).toBe("inspect")
      expectAdminEvent(event, "alice")
    }
  })

  test("a prod path is switched off only once the path itself is typed", async ({
    page,
    lane,
    stream,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", `#/secrets/${prod}`)
    const row = page.locator(`tr[data-version="${prodWritten.version}"]`)
    await expect(row).toHaveAttribute("data-active", "true")
    await settle(page)

    const mark = await stream.mark()
    await page.getByRole("button", { name: "끄기", exact: true }).click()
    const dialog = page.getByRole("alertdialog", { name: "경로 끄기" })
    await expect(dialog.getByRole("button", { name: "취소" })).toBeFocused()
    const typed = dialog.getByLabel(TYPE_THE_PATH)
    await expect(typed).toHaveAttribute(
      "data-testid",
      "deactivate-confirm-path"
    )
    const confirm = dialog.getByRole("button", { name: "경로 끄기" })
    await expect(confirm).toBeDisabled()
    // Anything but the path keeps it disabled: a prefix, another case, another path.
    for (const wrong of [
      prod.slice(0, -1),
      prod.toUpperCase(),
      path,
      `${prod}/`,
    ]) {
      await typed.fill(wrong)
      await expect(confirm, wrong).toBeDisabled()
    }
    // The typed path does not outlive the dialog.
    await typed.fill(prod)
    await expect(confirm).toBeEnabled()
    await dialog.getByRole("button", { name: "취소" }).click()
    await expect(dialog).toBeHidden()
    await page.getByRole("button", { name: "끄기", exact: true }).click()
    await expect(typed).toHaveValue("")
    await expect(confirm).toBeDisabled()
    await settle(page)
    expect(await stream.since(mark)).toEqual([])

    // The path as typed (a paste may bring surrounding whitespace): one deactivation.
    await typed.fill(` ${prod} `)
    await expect(confirm).toBeEnabled()
    await confirm.click()
    await expect(dialog).toBeHidden()
    await expect(row).toHaveAttribute("data-active", "false")
    await settle(page)
    const deactivations = (await stream.since(mark)).filter(
      (event) => event.fields.event_type === "secret_deactivate"
    )
    expect(deactivations).toHaveLength(1)
    expectAdminEvent(deactivations[0], "alice")
    expect(deactivations[0].fields.secret_path).toBe(prod)
    expect(deactivations[0].fields.prior_active_version).toBe(
      prodWritten.version
    )
  })

  test("the app's own secrets offer no way to switch them off", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", `#/secrets/${own}`)
    await expect(page.getByText("자기 시크릿 · 재시작 후 적용")).toBeVisible()
    // Precondition: it IS active, so the missing button is the own-secret rule, not the
    // no-active-version one.
    await expect(page.locator('tr[data-active="true"]')).toHaveCount(1)
    await expect(
      page.getByRole("button", { name: "끄기", exact: true })
    ).toHaveCount(0)
  })
})
