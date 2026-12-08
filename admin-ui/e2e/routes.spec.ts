import type { Request } from "@playwright/test"

import {
  AUDIT_DEFAULT_PRESET,
  AUDIT_PATH,
  AUDIT_PRESETS,
} from "../src/lib/constants.ts"
import { OPERATORS } from "./lane.ts"
import { appUrl, expect, signIn, test } from "./fixtures.ts"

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

// 감사 opens on a linked window only when both bounds are whole-second instants with an
// offset, in order (lib/route.ts); a deep link without one opens the default preset.
test("a 감사 deep link without a usable window opens the default window", async ({
  page,
  lane,
}) => {
  const found = AUDIT_PRESETS.find((item) => item.id === AUDIT_DEFAULT_PRESET)
  if (found === undefined) throw new Error("no default preset")
  const preset = found
  const span = preset.seconds * 1000
  const step = preset.stepSeconds * 1000
  const isSearch = (request: Request) =>
    new URL(request.url()).pathname === AUDIT_PATH
  const since = "2026-12-07T01:02:03Z"
  const until = "2026-12-08T01:02:03Z"
  const query = (params: Record<string, string>) =>
    `#/audit?${new URLSearchParams(params)}`

  async function opensTheDefault(request: Promise<Request>) {
    const params = new URL((await request).url()).searchParams
    const length =
      Date.parse(params.get("until") ?? "") -
      Date.parse(params.get("since") ?? "")
    expect([span, span + step]).toContain(length)
    expect(params.has("action")).toBe(false)
    await expect(
      page.getByRole("button", { name: preset.label, exact: true })
    ).toHaveAttribute("aria-pressed", "true")
    await expect(page.getByTestId("audit-chip")).toHaveCount(0)
  }

  // Loaded afresh on the plain menu route…
  const first = page.waitForRequest(isSearch)
  await signIn(page, lane.keyedUrl, "alice", "#/audit")
  await opensTheDefault(first)

  // …and reached from inside the app with a window it cannot open on.
  for (const hash of [
    query({ since: until, until: since, action: "permission_denied" }),
    query({ since: "2026-12-07T01:02:03.500Z", until }),
    query({ since: "2026-12-07T01:02:03", until }),
    query({ action: "permission_denied" }),
  ]) {
    await page.getByRole("link", { name: "개요", exact: true }).click()
    await expect(
      page.getByRole("heading", { name: "개요", exact: true })
    ).toBeVisible()
    const searched = page.waitForRequest(isSearch)
    await page.evaluate((next) => {
      window.location.hash = next
    }, hash)
    await opensTheDefault(searched)
  }
})
