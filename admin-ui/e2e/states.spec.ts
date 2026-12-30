import type { Page } from "@playwright/test"

import { expectAccessible } from "./accessibility.ts"
import {
  apiSignIn,
  apiWrite,
  appUrl,
  expect,
  signIn,
  test,
  uniquePath,
  uniqueValue,
} from "./fixtures.ts"
import { CUSTOM_SINCE_LABEL, CUSTOM_UNTIL_LABEL } from "./kst.ts"
import { AUDIT_STATEMENT_TIMEOUT_MS } from "./lane.ts"
import { expectPageFits, HEIGHT, WIDTHS } from "./viewport.ts"

// The screens as they stand after a refusal or a link (#112), judged as the settled ones
// are: axe's WCAG 2 A/AA rules in both schemes (a11y.spec.ts), and no page wider than its
// window (layout.spec.ts).

// Every read waiting on the held audit table is cancelled by PostgreSQL after one statement
// timeout; as long again for the rest of the request.
const REFUSED_WITHIN_MS = 2 * AUDIT_STATEMENT_TIMEOUT_MS

const path = uniquePath("wmah-states")

// Each screen that reads PostgreSQL, with how many audit_query_timeout notices it shows
// when every such read is cancelled.
const AUDIT_READERS = [
  { name: "overview", hash: "#/overview", notices: 1 },
  { name: "inventory", hash: "#/inventory", notices: 1 },
  // The recent-audit card's and the version timeline's, under a versions table that offers
  // both switches.
  { name: "secret detail", hash: `#/secrets/${path}`, notices: 2 },
  // The histogram's and the search's.
  { name: "audit", hash: "#/audit", notices: 2 },
] as const

/** The screen as it stands, in both schemes and at every width. */
async function expectSound(page: Page, scope: string) {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme })
    await expect(page.locator("html")).toHaveClass(
      new RegExp(`\\b${colorScheme}\\b`)
    )
    await expectAccessible(page, `${scope} (${colorScheme})`)
  }
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: HEIGHT })
    await expectPageFits(page, `${scope} at ${width}px`)
  }
}

test.describe("screen states", () => {
  test.beforeAll(async ({ lane }) => {
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    await apiWrite(bob, path, uniqueValue("states-old"), false)
    await apiWrite(bob, path, uniqueValue("states-active"), true)
    await apiWrite(bob, path, uniqueValue("states-pending"), false)
    await bob.context.dispose()
  })

  test("a cancelled audit query's notice passes WCAG 2 A/AA and fits, on every screen that reads the audit table", async ({
    page,
    browser,
    lane,
    auditLock,
  }) => {
    // Waiting out the backend's statement timeout, and eight axe passes.
    test.slow()
    await signIn(page, lane.keyedUrl, "alice", "#/write")
    const storageState = await page.context().storageState()
    // One context each, so no screen's reads queue behind another's connections: the
    // screens wait out the one timeout together.
    const contexts = await Promise.all(
      AUDIT_READERS.map(() => browser.newContext({ storageState }))
    )
    try {
      await auditLock.hold()
      const screens = await Promise.all(
        AUDIT_READERS.map(async ({ name, hash, notices }, index) => {
          const screen = await contexts[index].newPage()
          await screen.goto(appUrl(lane.keyedUrl, hash))
          await expect(
            screen.locator('[data-error-code="audit_query_timeout"]'),
            name
          ).toHaveCount(notices, { timeout: REFUSED_WITHIN_MS })
          return { name, screen }
        })
      )
      await auditLock.release()
      for (const { name, screen } of screens)
        await expectSound(screen, `${name}, audit query cancelled`)
    } finally {
      for (const context of contexts) await context.close()
    }
  })

  test("a refused 직접 지정 passes WCAG 2 A/AA and fits, with a notice on both fields", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/audit")
    await page.getByRole("button", { name: "직접 지정", exact: true }).click()
    // A five-digit year: the browser takes it, no instant here has it (audit.spec.ts).
    for (const field of [CUSTOM_SINCE_LABEL, CUSTOM_UNTIL_LABEL])
      await page.getByLabel(field).fill("20261-01-01T00:00")
    await page.getByRole("button", { name: "기간 적용" }).click()
    await expect(
      page.getByRole("form", { name: "직접 지정 기간" }).getByRole("alert")
    ).toHaveCount(2)
    await expect(page.getByTestId("audit-row-count")).toBeVisible()
    await expect(page.getByTestId("histogram-total")).toBeVisible()
    await expectSound(page, "audit, 직접 지정 refused")
  })

  test("감사 opened from a 24-hour figure passes WCAG 2 A/AA and fits", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    await page.locator('tr[data-ledger="denied"]').getByRole("link").click()
    // The linked window, to the second, in the two inputs, and its action as a chip.
    await expect(page.getByLabel(CUSTOM_SINCE_LABEL)).toBeVisible()
    await expect(page.getByTestId("audit-chip")).toBeVisible()
    await expect(page.getByTestId("audit-row-count")).toBeVisible()
    await expect(page.getByTestId("histogram-total")).toBeVisible()
    await expectSound(page, "audit, opened from the overview")
  })
})
