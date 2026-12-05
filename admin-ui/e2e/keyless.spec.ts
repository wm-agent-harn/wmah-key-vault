import { expectAccessible } from "./accessibility.ts"
import {
  apiSignIn,
  apiWrite,
  expect,
  settle,
  signIn,
  test,
  uniquePath,
  uniqueValue,
  type Written,
} from "./fixtures.ts"

// The keyless backend runs with neither master-key opt-in: metadata reads work, and
// write / activate / reveal answer 503 master_key_disabled.

const path = uniquePath("wmah-keyless")
let written: Written

test.describe("without the master key", () => {
  test.beforeAll(async ({ lane }) => {
    // Seeded through the keyed backend; both share Redis.
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    written = await apiWrite(bob, path, uniqueValue("keyless"), true)
    await bob.context.dispose()
  })

  test("a refused write shows the banner, writes nothing, and reads keep working", async ({
    page,
    lane,
    stream,
  }) => {
    await signIn(page, lane.keylessUrl, "alice", "#/write")
    const [env, service, name] = uniquePath("wmah-keyless", "REFUSED").split(
      "/"
    )
    await page.getByLabel("env").fill(env)
    await page.getByLabel("service").fill(service)
    await page.getByLabel("secret name").fill(name)
    await page.getByLabel("값").fill(uniqueValue("refused"))
    const mark = await stream.mark()
    await page.getByRole("button", { name: "저장" }).click()
    const banner = page.getByTestId("key-banner")
    await expect(banner).toContainText("조회는 계속")
    // No opt-in is the deployment's choice, not a fault: a warning, not red (A14).
    await expect(banner).toHaveAttribute("data-variant", "warning")
    await expect(
      page.locator('[data-error-code="master_key_disabled"]')
    ).toBeVisible()
    await settle(page)
    expect(await stream.since(mark)).toEqual([])

    // The warning banner and the refusal's ErrorAlert together, in both schemes — the
    // keyed lane (a11y.spec) never shows the warning variant.
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme })
      await expectAccessible(page, `refused write (${colorScheme})`)
    }

    // Reads still work, and the banner stays up while they do.
    await page.getByRole("link", { name: "인벤토리" }).click()
    await expect(page.locator(`tr[data-path="${path}"]`)).toBeVisible()
    await expect(banner).toBeVisible()
  })

  test("a refused reveal discloses nothing and records nothing", async ({
    page,
    lane,
    stream,
  }) => {
    await signIn(page, lane.keylessUrl, "alice", `#/secrets/${path}`)
    await page
      .getByRole("button", { name: `${written.version} 평문 보기` })
      .click()
    const region = page.getByRole("region", {
      name: `평문 보기 · ${written.version}`,
    })
    await region.getByLabel("사유").fill("E2E keyless reveal")
    await settle(page)
    const mark = await stream.mark()
    await region.getByRole("button", { name: "평문 보기" }).click()
    await expect(
      region.locator('[data-error-code="master_key_disabled"]')
    ).toBeVisible()
    await expect(region.getByTestId("revealed-value")).toHaveCount(0)
    await expect(page.getByTestId("key-banner")).toBeVisible()
    await settle(page)
    expect(await stream.since(mark)).toEqual([])
  })

  test("the overview says the deployment is keyless", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keylessUrl, "alice", "#/overview")
    await expect(page.locator('[data-kpi="master-key-source"]')).toHaveText(
      "disabled"
    )
    await expect(page.getByText("마스터 키 opt-in 없음")).toBeVisible()
    // The same choice as the key banner: a warning, not red (A14) — and legible in both
    // schemes, which the keyed lane's overview never shows.
    await expect(page.getByTestId("master-key-optin")).toHaveAttribute(
      "data-variant",
      "warning"
    )
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme })
      await expectAccessible(page, `keyless overview (${colorScheme})`)
    }
  })
})
