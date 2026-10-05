import { JSON_MEDIA_TYPE, LOGIN_PATH } from "../src/lib/constants.ts"
import { KEY_PREFIX, KEYLESS_LOGIN_MAX_FAILURES } from "./lane.ts"
import { appUrl, expect, settle, signIn, test } from "./fixtures.ts"

test("signing in sends JSON and shows the operator and the Redis key prefix", async ({
  page,
  lane,
  traffic,
}) => {
  await signIn(page, lane.keyedUrl, "alice")
  const login = traffic.requests.find(
    (request) => new URL(request.url).pathname === LOGIN_PATH
  )
  expect(login?.method).toBe("POST")
  expect(login?.headers["content-type"]).toBe(JSON_MEDIA_TYPE)
  await expect(page.getByTestId("key-prefix")).toContainText(KEY_PREFIX)
})

test("a wrong password is refused with the backend's reason", async ({
  page,
  lane,
}) => {
  await page.goto(appUrl(lane.keyedUrl))
  await page.getByLabel("운영자").fill("bob")
  await page.getByLabel("비밀번호").fill("not the password at all")
  await page.getByRole("button", { name: "로그인" }).click()
  await expect(
    page.locator('[data-error-code="invalid_credentials"]')
  ).toContainText("비밀번호가 틀렸습니다")
  await expect(page.getByTestId("signed-in-user")).toHaveCount(0)
})

test("a lost session (401) sends the operator back to sign-in, having read nothing", async ({
  page,
  context,
  lane,
  stream,
}) => {
  await signIn(page, lane.keyedUrl, "alice", "#/inventory")
  await expect(page.getByRole("heading", { name: "인벤토리" })).toBeVisible()
  await settle(page)
  const before = await stream.length()
  await context.clearCookies()
  await page.getByRole("button", { name: "새로고침" }).click()
  await expect(page.getByRole("button", { name: "로그인" })).toBeVisible()
  await expect(
    page.getByText("세션이 만료되었거나 거부되었습니다")
  ).toBeVisible()
  // The refused refresh reached no store call, so it left no audit event.
  expect(await stream.length()).toBe(before)
})

test("signing out ends the session in this browser", async ({ page, lane }) => {
  await signIn(page, lane.keyedUrl, "alice")
  await page.getByRole("button", { name: "로그아웃" }).click()
  await expect(page.getByText("로그아웃했습니다")).toBeVisible()
  await page.reload()
  await expect(page.getByRole("button", { name: "로그인" })).toBeVisible()
})

test("too many failed sign-ins show the wait from Retry-After (429)", async ({
  page,
  lane,
}) => {
  // The keyless backend locks an account after KEYLESS_LOGIN_MAX_FAILURES failures.
  const name = `locked-${Date.now().toString(36)}`
  await page.goto(appUrl(lane.keylessUrl))
  await page.getByLabel("운영자").fill(name)
  await page.getByLabel("비밀번호").fill("wrong password, every time")
  for (let attempt = 0; attempt < KEYLESS_LOGIN_MAX_FAILURES; attempt++) {
    const refused = page.waitForResponse(
      (response) => new URL(response.url()).pathname === LOGIN_PATH
    )
    await page.getByRole("button", { name: "로그인" }).click()
    expect((await refused).status()).toBe(401)
  }
  const limited = page.waitForResponse(
    (response) => new URL(response.url()).pathname === LOGIN_PATH
  )
  await page.getByRole("button", { name: "로그인" }).click()
  const response = await limited
  expect(response.status()).toBe(429)
  const retryAfter = response.headers()["retry-after"]
  expect(retryAfter).toMatch(/^\d+$/)
  await expect(
    page.locator('[data-error-code="too_many_attempts"]')
  ).toContainText(`${retryAfter}초 후 다시 시도`)
})
