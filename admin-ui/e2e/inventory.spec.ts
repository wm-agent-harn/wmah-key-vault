import { OWN_SERVICE_SEGMENT } from "../src/lib/constants.ts"
import {
  apiSignIn,
  apiWrite,
  expandAllGroups,
  expandGroupOf,
  expect,
  expectAdminEvent,
  groupKeyOf,
  settle,
  signIn,
  test,
  uniquePath,
  uniqueValue,
} from "./fixtures.ts"
import { OPERATORS } from "./lane.ts"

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

    for (const path of [active, inactive, own]) await expandGroupOf(page, path)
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
      // The path's group row: the palette finds a path whatever is open.
      await expect(
        page.locator(`tr[data-group="${groupKeyOf(active)}"]`)
      ).toBeVisible()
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

  test("groups every path under its env/service, each group collapsed at first (#1, #2, #3)", async ({
    page,
    lane,
    stream,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/inventory")
    const paths = await stream.paths()
    await expect(page.getByTestId("inventory-count")).toHaveText(
      String(paths.length)
    )
    const shown = await page.evaluate(() => {
      const rows = [
        ...document.querySelectorAll<HTMLTableRowElement>("tr[data-path]"),
      ]
      return {
        groups: [
          ...document.querySelectorAll<HTMLTableRowElement>("tr[data-group]"),
        ].map((group) => {
          const toggle = group.querySelector("button[aria-expanded]")
          const ids = (toggle?.getAttribute("aria-controls") ?? "")
            .split(" ")
            .filter((id) => id !== "")
          return {
            key: group.dataset.group ?? "",
            expanded: toggle?.getAttribute("aria-expanded") ?? null,
            // What aria-controls names, resolved; null for an id with no element.
            controls: ids.map(
              (id) => document.getElementById(id)?.dataset.path ?? null
            ),
            rows: rows
              .filter((row) => row.dataset.groupOf === group.dataset.group)
              .map((row) => row.dataset.path ?? ""),
          }
        }),
        paths: rows.map((row) => row.dataset.path ?? ""),
        visibility: [
          ...new Set(rows.map((row) => getComputedStyle(row).visibility)),
        ],
        height: rows.reduce(
          (sum, row) => sum + row.getBoundingClientRect().height,
          0
        ),
        // A closed row's link takes no focus.
        focusable: rows.filter((row) => {
          const link = row.querySelector("a")
          link?.focus()
          return link !== null && document.activeElement === link
        }).length,
      }
    })
    // One row per env/service, every path in the DOM under its group's row.
    expect(shown.groups.map((group) => group.key).sort()).toEqual(
      [...new Set(paths.map(groupKeyOf))].sort()
    )
    expect([...shown.paths].sort()).toEqual([...paths].sort())
    for (const group of shown.groups) {
      expect(group.expanded, group.key).toBe("false")
      expect(group.rows.length, group.key).toBeGreaterThan(0)
      for (const path of group.rows) expect(groupKeyOf(path)).toBe(group.key)
      expect(group.controls, group.key).toEqual(group.rows)
    }
    // Collapsed: not on screen, no height, no focus.
    expect(shown.visibility).toEqual(["collapse"])
    expect(shown.height).toBeLessThan(1)
    expect(shown.focusable).toBe(0)

    // Opening a group shows every cell its rows had before groups.
    await expandGroupOf(page, active)
    const row = page.locator(`tr[data-path="${active}"]`)
    await expect(row.getByRole("link", { name: active })).toBeVisible()
    const cells = row.locator("td")
    await expect(cells).toHaveCount(await page.locator("thead th").count())
    for (const cell of await cells.all()) await expect(cell).toBeVisible()
    await expect(row).toContainText("활성")
    // Activated today: the age bar is drawn empty, beside its day count.
    await expect(row.getByTestId("rotation-age-bar")).toBeAttached()
    await expect(row).toContainText("0일")
  })

  test("an opened group stays open through the session, and the next sign-in starts collapsed (#6)", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/inventory")
    await expect(page.getByTestId("inventory-count")).toBeVisible()
    const storage = () =>
      page.evaluate(() => ({
        local: Object.keys(localStorage).sort(),
        session: Object.keys(sessionStorage).sort(),
      }))
    const before = await storage()
    const toggle = page.locator(
      `tr[data-group="${groupKeyOf(active)}"] button[aria-expanded]`
    )
    const row = page.locator(`tr[data-path="${active}"]`)
    const open = page.locator('tr[data-group][data-expanded="true"]')

    // Into the path and Back: the screen is remounted, the group still open.
    await expandGroupOf(page, active)
    await row.getByRole("link").click()
    await expect(page.getByRole("heading", { name: active })).toBeVisible()
    await page.goBack()
    await expect(row).toBeVisible()
    await expect(toggle).toHaveAttribute("aria-expanded", "true")

    await page.getByRole("button", { name: "모두 접기" }).click()
    await expect(open).toHaveCount(0)
    await expect(row).toBeHidden()
    await expandAllGroups(page)
    await expect(
      page.locator('tr[data-path][data-collapsed="true"]')
    ).toHaveCount(0)

    // Signing out and in again: every group collapsed.
    await page.getByRole("button", { name: "로그아웃" }).click()
    await page.getByLabel("운영자").fill("alice")
    await page.getByLabel("비밀번호").fill(OPERATORS.alice)
    await page.getByRole("button", { name: "로그인" }).click()
    await expect(page.getByTestId("inventory-count")).toBeVisible()
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await expect(open).toHaveCount(0)

    // A reload: collapsed again.
    await expandGroupOf(page, active)
    await page.reload()
    await expect(page.getByTestId("inventory-count")).toBeVisible()
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await expect(row).toBeHidden()

    // Nothing of it was kept in Web Storage.
    expect(await storage()).toEqual(before)
  })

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
