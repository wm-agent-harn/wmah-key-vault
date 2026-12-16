import {
  CSRF_HEADER_NAME,
  LOGIN_PATH,
  SESSION_PATH,
} from "../src/lib/constants.ts"
import { OPERATORS } from "./lane.ts"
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

// A session token embeds its expiry in whole seconds, so a sign-in within the same second
// would reissue the same token (and the same CSRF token). Waiting this long guarantees a
// different one; the test asserts that it got one.
const NEW_SECOND_MS = 1_100

test("a stale CSRF token is refused, the session is re-read, and the retry succeeds", async ({
  page,
  context,
  lane,
  stream,
  traffic,
}) => {
  const path = uniquePath("wmah-csrf")
  const bob = await apiSignIn(lane.keyedUrl, "bob")
  await apiWrite(bob, path, uniqueValue("one"), true)
  const target = await apiWrite(bob, path, uniqueValue("two"), false)
  await bob.context.dispose()

  await signIn(page, lane.keyedUrl, "alice", `#/secrets/${path}`)
  await expect(
    page.getByRole("button", { name: `활성화 · ${target.version}` })
  ).toBeVisible()
  const firstCookie = (await context.cookies()).find(
    (cookie) => cookie.httpOnly
  )?.value

  // Signing in again elsewhere in this browser replaces the session cookie; this page
  // still holds the CSRF token of the old one.
  await page.waitForTimeout(NEW_SECOND_MS)
  const again = await context.request.post(`${lane.keyedUrl}${LOGIN_PATH}`, {
    data: { user: "alice", password: OPERATORS.alice },
  })
  expect(again.status()).toBe(200)
  const secondCookie = (await context.cookies()).find(
    (cookie) => cookie.httpOnly
  )?.value
  expect(secondCookie).toBeTruthy()
  expect(secondCookie).not.toBe(firstCookie)

  await settle(page)
  const mark = await stream.mark()
  const since = Date.now()
  await page.getByRole("button", { name: `활성화 · ${target.version}` }).click()
  const dialog = page.getByRole("alertdialog", { name: "버전 활성화" })
  const refused = page.waitForResponse((response) =>
    response.url().endsWith("/activate")
  )
  await dialog.getByRole("button", { name: `${target.version} 활성화` }).click()
  expect((await refused).status()).toBe(403)
  await expect(
    dialog.locator('[data-error-code="csrf_token_invalid"]')
  ).toContainText("다시 시도")

  // The refusal made the page re-read its session, and nothing was activated.
  const sent = traffic.apiRequests(since)
  const refusedAt = sent.findIndex((request) =>
    request.url.endsWith("/activate")
  )
  expect(
    sent
      .slice(refusedAt + 1)
      .some(
        (request) =>
          request.method === "GET" && request.url.endsWith(SESSION_PATH)
      )
  ).toBe(true)
  await settle(page)
  expect(
    (await stream.since(mark)).filter(
      (event) => event.fields.event_type === "secret_activate"
    )
  ).toEqual([])

  // The retry carries the fresh token and goes through.
  const retried = page.waitForResponse((response) =>
    response.url().endsWith("/activate")
  )
  await dialog.getByRole("button", { name: `${target.version} 활성화` }).click()
  const retry = await retried
  expect(retry.status()).toBe(200)
  expect(retry.request().headers()[CSRF_HEADER_NAME]).not.toBe(
    sent[refusedAt].headers[CSRF_HEADER_NAME]
  )
  await expect(dialog).toBeHidden()
  await settle(page)
  const activations = (await stream.since(mark)).filter(
    (event) => event.fields.event_type === "secret_activate"
  )
  expect(activations).toHaveLength(1)
  expectAdminEvent(activations[0], "alice")
  expect(activations[0].fields.version).toBe(target.version)
})
