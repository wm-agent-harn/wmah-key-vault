import { PROD_ENV } from "../src/lib/constants.ts"
import { expectAccessible } from "./accessibility.ts"
import {
  apiSignIn,
  apiWrite,
  appUrl,
  expandAllGroups,
  expandGroupOf,
  expect,
  signIn,
  test,
  uniquePath,
  uniqueValue,
  type Written,
} from "./fixtures.ts"
import { CUSTOM_SINCE_LABEL } from "./kst.ts"

// axe's WCAG 2 A/AA rules — colour contrast included — on every screen and every dialog,
// in the light and the dark scheme.

const path = uniquePath("wmah-a11y")
// A prod path: its switch-off dialog asks for the path to be typed.
const prod = `${PROD_ENV}/${uniquePath("x").split("/")[0]}/TOKEN`
let older: Written
let newer: Written

test.describe("accessibility", () => {
  test.beforeAll(async ({ lane }) => {
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    older = await apiWrite(bob, path, uniqueValue("a11y-old"), false)
    newer = await apiWrite(bob, path, uniqueValue("a11y-new"), true)
    await apiWrite(bob, prod, uniqueValue("a11y-prod"), true)
    await bob.context.dispose()
  })

  for (const colorScheme of ["light", "dark"] as const) {
    test(`screens and dialogs pass WCAG 2 A/AA (${colorScheme})`, async ({
      page,
      lane,
    }) => {
      // One walk through every screen and dialog, with an axe pass at each state — over a
      // dozen passes, the audit ones on a 50-row table with the histogram's bars and bucket
      // table. Alone it takes ~30 s; as the lane's first test on a cold browser it can pass
      // the default 60 s while axe is still analysing. slow() triples the budget; no check
      // is relaxed.
      test.slow()
      await page.emulateMedia({ colorScheme })
      await page.goto(appUrl(lane.keyedUrl))
      await expect(page.getByRole("button", { name: "로그인" })).toBeVisible()
      await expectAccessible(page, "sign-in")

      await signIn(page, lane.keyedUrl, "alice", "#/overview")
      await expect(page.locator('[data-kpi="secrets"]')).toBeVisible()
      // The ledger's sparklines are drawn.
      await expect(page.getByTestId("series-keyless")).toBeVisible()
      await expectAccessible(page, "overview")

      await page.getByRole("link", { name: "인벤토리" }).click()
      await expect(page.getByTestId("inventory-count")).toBeVisible()
      // Settled: both reads are over, so 새로고침 is enabled again, and the 7일 활동 is drawn.
      await expect(page.getByRole("button", { name: "새로고침" })).toBeEnabled()
      await expect(page.getByTestId("activity-totals").first()).toBeVisible()
      await expectAccessible(page, "inventory, every group collapsed")
      await expandGroupOf(page, path)
      await expectAccessible(page, "inventory, one group open")
      await expandAllGroups(page)
      await expectAccessible(page, "inventory, every group open")
      // Sorted by rotation age (the sort header's state).
      const age = page.getByRole("columnheader", { name: "활성 후 경과일" })
      await age.getByRole("button").click()
      await expect(age).toHaveAttribute("aria-sort", "descending")
      await expectAccessible(page, "inventory sorted")

      await page.keyboard.press("Control+K")
      await expect(
        page.getByRole("dialog", { name: "경로 검색" })
      ).toBeVisible()
      await expectAccessible(page, "command palette")
      await page.keyboard.press("Escape")

      await page.goto(appUrl(lane.keyedUrl, `#/secrets/${path}`))
      await expect(
        page
          .getByTestId("secret-recent-audit")
          .or(page.getByText("기록이 없습니다."))
      ).toBeVisible()
      await expect(
        page
          .getByTestId("version-history-list")
          .or(page.getByTestId("version-history-empty"))
      ).toBeVisible()
      await expectAccessible(page, "secret detail")

      await page
        .getByRole("button", { name: `롤백 · ${older.version}` })
        .click()
      await expect(
        page.getByRole("alertdialog", { name: "버전 롤백" })
      ).toBeVisible()
      await expectAccessible(page, "rollback dialog")
      await page.keyboard.press("Escape")

      // The reveal opens in the row: the reason form, then the value.
      await page
        .getByRole("button", { name: `${newer.version} 평문 보기` })
        .click()
      const reveal = page.getByRole("region", {
        name: `평문 보기 · ${newer.version}`,
      })
      await expect(reveal).toBeVisible()
      await expectAccessible(page, "reveal row (reason)")
      await reveal.getByLabel("사유").fill(`E2E a11y ${colorScheme}`)
      await reveal.getByRole("button", { name: "평문 보기" }).click()
      await expect(reveal.getByTestId("revealed-value")).toBeVisible()
      await expectAccessible(page, "reveal row (value)")
      await page.keyboard.press("Escape")
      await expect(reveal).toBeHidden()

      await page.getByRole("button", { name: "끄기", exact: true }).click()
      await expect(
        page.getByRole("alertdialog", { name: "경로 끄기" })
      ).toBeVisible()
      await expectAccessible(page, "deactivate dialog")
      await page.keyboard.press("Escape")

      await page.goto(appUrl(lane.keyedUrl, `#/secrets/${prod}`))
      await page.getByRole("button", { name: "끄기", exact: true }).click()
      await expect(page.getByTestId("deactivate-confirm-path")).toBeVisible()
      await expectAccessible(page, "prod deactivate dialog")
      await page.keyboard.press("Escape")

      await page.getByRole("link", { name: "새 시크릿" }).click()
      await expect(page.getByLabel("값")).toBeVisible()
      await expectAccessible(page, "write")

      await page.getByRole("link", { name: "감사" }).click()
      await expect(page.getByTestId("audit-row-count")).toBeVisible()
      await expect(page.getByTestId("histogram-total")).toBeVisible()
      await expectAccessible(page, "audit")

      // The histogram's text equivalent, open.
      await page.getByRole("button", { name: "표로 보기" }).click()
      await expect(page.locator("tr[data-bucket-row]").first()).toBeVisible()
      await expectAccessible(page, "audit histogram table")

      // Both editors open: 직접 지정 and 필터 추가.
      await page.getByRole("button", { name: "직접 지정" }).click()
      await page.getByRole("button", { name: "필터 추가" }).click()
      const editor = page.getByRole("form", { name: "필터 추가" })
      await expect(editor).toBeVisible()
      await expect(page.getByLabel(CUSTOM_SINCE_LABEL)).toBeVisible()
      await expectAccessible(page, "audit editors")

      // A chip, and a row opened to its raw event.
      await editor.getByLabel("actor", { exact: true }).fill("alice")
      await editor.getByRole("button", { name: "검색", exact: true }).click()
      await expect(page.getByTestId("audit-chip")).toBeVisible()
      await page
        .locator("tr[data-entry-id]")
        .first()
        .getByRole("button", { name: "원본 보기" })
        .click()
      await expect(page.getByTestId("audit-raw")).toBeVisible()
      await expectAccessible(page, "audit chip and raw row")
    })
  }
})
