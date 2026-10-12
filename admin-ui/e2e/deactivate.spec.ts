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

// Switching a path off (kv#90): its activation pointer goes, its versions stay, and the
// page shows the path as having no active version — judged by the audit stream.

const path = uniquePath("wmah-deactivate")
// The app's own secrets: the service segment is what makes them so.
const own = uniquePath("wmah-vault-admin", "E2E_OWN_DEACTIVATE")
let written: Written

test.describe("switching a path off", () => {
  test.beforeAll(async ({ lane }) => {
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    written = await apiWrite(bob, path, uniqueValue("deactivate"), true)
    await apiWrite(bob, own, uniqueValue("own"), true)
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
    await dialog.getByRole("button", { name: "취소" }).click()
    await expect(dialog).toBeHidden()
    await settle(page)
    expect(await stream.since(mark)).toEqual([])
    await expect(row).toHaveAttribute("data-active", "true")
    await expect(page.getByText("활성 버전 없음")).toHaveCount(0)

    // Confirm: exactly one deactivation, recorded as alice through this app.
    mark = await stream.mark()
    await page.getByRole("button", { name: "끄기", exact: true }).click()
    await expect(dialog).toBeVisible()
    await dialog.getByRole("button", { name: "끄기 확인" }).click()
    await expect(dialog).toBeHidden()
    await expect(page.getByText("활성 버전 없음")).toBeVisible()
    await expect(row).toHaveAttribute("data-active", "false")
    // Turning it back on is the ordinary activation, offered on the version again.
    await expect(
      page.getByRole("button", { name: `${written.version} 활성화` })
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
