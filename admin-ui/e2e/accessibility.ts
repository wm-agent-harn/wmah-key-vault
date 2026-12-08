import { AxeBuilder } from "@axe-core/playwright"
import type { Page } from "@playwright/test"

import { expect } from "./fixtures.ts"

// axe's WCAG 2 A/AA rules — colour contrast included — on the screen as it stands.

export async function expectAccessible(page: Page, scope: string) {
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
