import { OWN_SERVICE_SEGMENT } from "../src/lib/constants.ts"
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
} from "./fixtures.ts"

const active = uniquePath("wmah-inventory", "ACTIVE")
const inactive = uniquePath("wmah-inventory", "NO_ACTIVE")
const own = uniquePath(OWN_SERVICE_SEGMENT, "WMAH_VAULT_ADMIN_DATABASE_URL")

test.describe("inventory", () => {
  test.beforeAll(async ({ lane }) => {
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    await apiWrite(bob, active, uniqueValue("active"), true)
    await apiWrite(bob, inactive, uniqueValue("inactive"), false)
    await apiWrite(bob, own, uniqueValue("own"), true)
    await bob.context.dispose()
  })

  test("lists every Redis path with its status, each read recorded as the operator", async ({
    page,
    lane,
    stream,
  }) => {
    const mark = await stream.mark()
    await signIn(page, lane.keyedUrl, "alice", "#/inventory")
    const paths = await stream.paths()
    await expect(page.getByTestId("inventory-count")).toHaveText(
      String(paths.length)
    )

    await expect(page.locator(`tr[data-path="${active}"]`)).toContainText(
      "활성"
    )
    await expect(page.locator(`tr[data-path="${inactive}"]`)).toContainText(
      "활성 버전 없음"
    )
    const ownRow = page.locator(`tr[data-path="${own}"]`)
    await expect(ownRow).toHaveAttribute("data-own-secret", "true")
    await expect(ownRow).toContainText("재시작 후 적용")

    await settle(page)
    const events = await stream.since(mark)
    expect(
      events.filter((event) => event.fields.operation === "list")
    ).toHaveLength(1)
    expect(
      events
        .filter((event) => event.fields.operation === "inspect")
        .map((event) => event.fields.secret_path)
        .sort()
    ).toEqual([...paths].sort())
    for (const event of events) expectAdminEvent(event, "alice")
  })

  for (const shortcut of ["Control+K", "Meta+K"]) {
    test(`${shortcut} finds a path and opens it, by keyboard alone, without a second read`, async ({
      page,
      lane,
      stream,
    }) => {
      await signIn(page, lane.keyedUrl, "alice", "#/inventory")
      await expect(page.locator(`tr[data-path="${active}"]`)).toBeVisible()
      await settle(page)
      const mark = await stream.mark()

      await page.keyboard.press(shortcut)
      const palette = page.getByRole("dialog", { name: "경로 검색" })
      await expect(palette).toBeVisible()
      const search = palette.getByRole("combobox", { name: "시크릿 경로 검색" })
      await expect(search).toBeFocused()
      await page.keyboard.type(active)
      await expect(palette.getByRole("option", { name: active })).toBeVisible()
      await page.keyboard.press("Enter")

      await expect(palette).toBeHidden()
      await expect(page).toHaveURL(
        new RegExp(
          `#/secrets/${active.split("/").map(encodeURIComponent).join("/")}$`
        )
      )
      await expect(page.getByRole("heading", { name: active })).toBeVisible()
      await settle(page)
      // The palette reused the cached inventory; the only read is the detail page's inspect.
      const events = await stream.since(mark)
      expect(
        events.map((event) => [
          event.fields.operation,
          event.fields.secret_path,
        ])
      ).toEqual([["inspect", active]])
    })
  }

  test("Escape closes the palette and returns focus", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/inventory")
    const opener = page.getByRole("button", { name: /경로 검색/ })
    await opener.focus()
    await page.keyboard.press("Enter")
    const palette = page.getByRole("dialog", { name: "경로 검색" })
    await expect(palette).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(palette).toBeHidden()
    await expect(opener).toBeFocused()
  })
})
