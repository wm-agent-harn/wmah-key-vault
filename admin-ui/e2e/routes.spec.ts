import { OPERATORS } from "./lane.ts"
import { appUrl, expect, test } from "./fixtures.ts"

// A secret's route carries its path percent-encoded, so a hand-edited or truncated link can
// hold an escape that decodes to nothing. That used to throw out of render and leave the
// page blank, signed in or not (kv#73). Such a link is refused like a partial path: a
// secret link lands on the inventory, a write link on the new-secret form.

const MALFORMED = "%E0%A4%A"
const BROKEN_SECRET = `#/secrets/${MALFORMED}/x/y`
const BROKEN_WRITE = `#/write/${MALFORMED}/x/y`

test("a link with a malformed escape opens a screen, not a blank page", async ({
  page,
  lane,
  traffic,
}) => {
  // Opened before signing in: the sign-in form still renders under it…
  await page.goto(appUrl(lane.keyedUrl, BROKEN_SECRET))
  await expect(page.getByRole("button", { name: "로그인" })).toBeVisible()
  await page.getByLabel("운영자").fill("alice")
  await page.getByLabel("비밀번호").fill(OPERATORS.alice)
  await page.getByRole("button", { name: "로그인" }).click()
  // …and signing in lands on the inventory.
  await expect(page.getByTestId("signed-in-user")).toHaveText("alice")
  await expect(page.getByRole("heading", { name: "인벤토리" })).toBeVisible()

  // Reached from inside the app, both routes that carry a path.
  await page.getByRole("link", { name: "개요", exact: true }).click()
  await expect(
    page.getByRole("heading", { name: "개요", exact: true })
  ).toBeVisible()
  await page.evaluate((hash) => {
    window.location.hash = hash
  }, BROKEN_WRITE)
  await expect(
    page.getByRole("heading", { name: "새 시크릿 쓰기" })
  ).toBeVisible()
  await page.evaluate((hash) => {
    window.location.hash = hash
  }, BROKEN_SECRET)
  await expect(page.getByRole("heading", { name: "인벤토리" })).toBeVisible()

  // Loaded afresh under it, with the session still valid.
  await page.reload()
  await expect(page.getByTestId("signed-in-user")).toHaveText("alice")
  await expect(page.getByRole("heading", { name: "인벤토리" })).toBeVisible()

  expect(traffic.console.join("\n")).not.toContain("URIError")
})
