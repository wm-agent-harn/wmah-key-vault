import {
  JSON_MEDIA_TYPE,
  LOGIN_PATH,
  SECRETS_PATH,
} from "../src/lib/constants.ts"
import { KEY_PREFIX, OPERATORS } from "./lane.ts"
import {
  apiSignIn,
  apiWrite,
  appUrl,
  expandGroupOf,
  expect,
  groupKeyOf,
  settle,
  signIn,
  test,
  uniquePath,
  uniqueValue,
} from "./fixtures.ts"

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

test("after a lost session, the next operator sees nothing read under the previous one", async ({
  page,
  context,
  lane,
  stream,
}) => {
  const path = uniquePath("wmah-expiry")
  const bob = await apiSignIn(lane.keyedUrl, "bob")
  await apiWrite(bob, path, uniqueValue("expiry"), true)
  await bob.context.dispose()

  // Alice reads a secret, then the inventory; the client caches both answers.
  await signIn(page, lane.keyedUrl, "alice", `#/secrets/${path}`)
  await expect(page.locator("tr[data-active=true]")).toBeVisible()
  await page.getByRole("link", { name: "인벤토리", exact: true }).click()
  await expandGroupOf(page, path)

  // Her session is lost: the next request is refused (401) and the sign-in form returns.
  await context.clearCookies()
  await page.getByRole("button", { name: "새로고침" }).click()
  await expect(
    page.getByText("세션이 만료되었거나 거부되었습니다")
  ).toBeVisible()

  // Bob signs in on the same page, without a reload.
  await page.getByLabel("운영자").fill("bob")
  await page.getByLabel("비밀번호").fill(OPERATORS.bob)
  await page.getByRole("button", { name: "로그인" }).click()
  await expect(page.getByTestId("signed-in-user")).toHaveText("bob")
  // The groups Alice opened are not his: every group starts collapsed again (#6).
  await expect(
    page.locator(`tr[data-group="${groupKeyOf(path)}"] button`)
  ).toHaveAttribute("aria-expanded", "false")
  await expect(page.locator(`tr[data-path="${path}"]`)).toBeHidden()
  await expandGroupOf(page, path)

  // He opens the secret Alice read, and his own read of it is held. Until it lands the
  // page has nothing to show: Alice's cached answer must not stand in for it (review U6:
  // the 401 is the only place that empties the cache before another operator signs in).
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let requested!: () => void
  const arrived = new Promise<void>((resolve) => {
    requested = resolve
  })
  const isDetail = (url: URL) => url.pathname === `${SECRETS_PATH}/${path}`
  await page.route(isDetail, async (route) => {
    requested()
    await held
    await route.continue()
  })
  await settle(page)
  const mark = await stream.mark()
  await page.locator(`tr[data-path="${path}"] a`).click()
  await arrived
  await expect(page.getByRole("heading", { name: path })).toBeVisible()
  await expect(page.locator("tr[data-version]")).toHaveCount(0)

  // Control: once his read lands, the same locator sees the versions — from his read.
  release()
  await expect(page.locator("tr[data-active=true]")).toBeVisible()
  await settle(page)
  expect(
    (await stream.since(mark)).map((event) => [
      event.fields.operation,
      event.fields.secret_path,
      event.fields.actor,
    ])
  ).toEqual([["inspect", path, "bob"]])
  await page.unroute(isDetail)
})

test("signing out ends the session in this browser", async ({ page, lane }) => {
  await signIn(page, lane.keyedUrl, "alice")
  await page.getByRole("button", { name: "로그아웃" }).click()
  await expect(page.getByText("로그아웃했습니다")).toBeVisible()
  await page.reload()
  await expect(page.getByRole("button", { name: "로그인" })).toBeVisible()
})
