import { AxeBuilder } from "@axe-core/playwright"
import type { Page } from "@playwright/test"

import {
  apiSignIn,
  apiWrite,
  appUrl,
  expect,
  signIn,
  test,
  uniquePath,
  uniqueValue,
  type Written,
} from "./fixtures.ts"

// axe's WCAG 2 A/AA rules — colour contrast included — on every screen and every dialog,
// in the light and the dark scheme.

const path = uniquePath("wmah-a11y")
let older: Written
let newer: Written

async function expectAccessible(page: Page, scope: string) {
  // Contrast is judged on the settled screen: mid-fade (a dialog opening, a button leaving
  // its disabled state) every colour is a blend, and the verdict would be the animation's.
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every((animation) => animation.playState !== "running")
  )
  const result = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa"])
    .analyze()
  const violations = result.violations.map((violation) => ({
    rule: violation.id,
    nodes: violation.nodes.map(
      (node) => `${node.target.join(" ")} — ${node.failureSummary ?? ""}`
    ),
  }))
  expect(violations, scope).toEqual([])
}

test.describe("accessibility", () => {
  test.beforeAll(async ({ lane }) => {
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    older = await apiWrite(bob, path, uniqueValue("a11y-old"), false)
    newer = await apiWrite(bob, path, uniqueValue("a11y-new"), true)
    await bob.context.dispose()
  })

  for (const colorScheme of ["light", "dark"] as const) {
    test(`screens and dialogs pass WCAG 2 A/AA (${colorScheme})`, async ({
      page,
      lane,
    }) => {
      await page.emulateMedia({ colorScheme })
      await page.goto(appUrl(lane.keyedUrl))
      await expect(page.getByRole("button", { name: "로그인" })).toBeVisible()
      await expectAccessible(page, "sign-in")

      await signIn(page, lane.keyedUrl, "alice", "#/overview")
      await expect(page.locator('[data-kpi="secrets"]')).toBeVisible()
      await expectAccessible(page, "overview")

      await page.getByRole("link", { name: "인벤토리" }).click()
      await expect(page.getByTestId("inventory-count")).toBeVisible()
      await expectAccessible(page, "inventory")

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
      await expectAccessible(page, "secret detail")

      await page.getByRole("button", { name: `${older.version} 롤백` }).click()
      await expect(page.getByRole("alertdialog")).toBeVisible()
      await expectAccessible(page, "activate dialog")
      await page.keyboard.press("Escape")

      await page
        .getByRole("button", { name: `${newer.version} 평문 보기` })
        .click()
      await expect(
        page.getByRole("dialog", { name: "평문 보기" })
      ).toBeVisible()
      await expectAccessible(page, "reveal dialog")
      await page.keyboard.press("Escape")

      await page.getByRole("button", { name: "끄기", exact: true }).click()
      await expect(
        page.getByRole("alertdialog", { name: "경로 끄기" })
      ).toBeVisible()
      await expectAccessible(page, "deactivate dialog")
      await page.keyboard.press("Escape")

      await page.getByRole("link", { name: "쓰기" }).click()
      await expect(page.getByLabel("값")).toBeVisible()
      await expectAccessible(page, "write")

      await page.getByRole("link", { name: "감사" }).click()
      await expect(page.getByTestId("audit-row-count")).toBeVisible()
      await expectAccessible(page, "audit")
    })
  }
})
