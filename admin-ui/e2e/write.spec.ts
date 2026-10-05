import type { Page } from "@playwright/test"

import { OWN_SERVICE_SEGMENT } from "../src/lib/constants.ts"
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
  type StreamEntry,
  type Traffic,
} from "./fixtures.ts"

async function storageDump(page: Page): Promise<string> {
  return await page.evaluate(() =>
    JSON.stringify([{ ...localStorage }, { ...sessionStorage }])
  )
}

/** The written value went to the backend once and is nowhere the browser keeps things. */
async function expectValueGone(
  page: Page,
  traffic: Traffic,
  events: StreamEntry[],
  value: string
) {
  await expect(page.getByLabel("값")).toHaveValue("")
  expect(await page.content()).not.toContain(value)
  expect(page.url()).not.toContain(value)
  expect(await storageDump(page)).not.toContain(value)
  expect(traffic.console.join("\n")).not.toContain(value)
  expect(
    traffic.requests.map((request) => request.url).join("\n")
  ).not.toContain(value)
  expect(JSON.stringify(events)).not.toContain(value)
}

async function fillPath(page: Page, path: string) {
  const [env, service, name] = path.split("/")
  await page.getByLabel("env").fill(env)
  await page.getByLabel("service").fill(service)
  await page.getByLabel("secret name").fill(name)
}

test("a new secret is written masked, activated, and recorded as the operator", async ({
  page,
  lane,
  stream,
  traffic,
}) => {
  const path = uniquePath("wmah-write")
  const value = uniqueValue("write")
  await signIn(page, lane.keyedUrl, "alice", "#/write")
  await fillPath(page, path)

  const input = page.getByLabel("값")
  await expect(input).toHaveAttribute("type", "password")
  await expect(input).toHaveAttribute("autocomplete", "off")
  await input.fill(value)
  const toggle = page.getByRole("switch", { name: "바로 활성화" })
  await expect(toggle).not.toBeChecked()
  await toggle.focus()
  await page.keyboard.press("Space")
  await expect(toggle).toBeChecked()

  const mark = await stream.mark()
  await page.getByRole("button", { name: "저장" }).click()
  const result = page.getByTestId("write-result")
  await expect(result).toContainText("활성화됨")
  await expect(page.getByTestId("restart-required")).toHaveCount(0)
  await settle(page)

  const events = await stream.since(mark)
  expect(events.map((event) => event.fields.event_type)).toEqual([
    "secret_write",
    "secret_activate",
  ])
  for (const event of events) {
    expectAdminEvent(event, "alice")
    expect(event.fields.secret_path).toBe(path)
  }
  await expect(result).toContainText(events[0].fields.version)
  await expectValueGone(page, traffic, events, value)
})

test("a new version without activation leaves the active version alone", async ({
  page,
  lane,
  stream,
  traffic,
}) => {
  const path = uniquePath("wmah-write")
  const bob = await apiSignIn(lane.keyedUrl, "bob")
  const first = await apiWrite(bob, path, uniqueValue("first"), true)
  await bob.context.dispose()

  const value = uniqueValue("second")
  await signIn(page, lane.keyedUrl, "alice", `#/write/${path}`)
  // The path comes from the secret's page and cannot be edited here.
  await expect(page.getByLabel("service")).toHaveAttribute("readonly", "")
  await page.getByLabel("값").fill(value)
  const mark = await stream.mark()
  await page.getByRole("button", { name: "저장" }).click()
  await expect(page.getByTestId("write-result")).toContainText("활성화 안 함")
  await settle(page)

  const events = await stream.since(mark)
  expect(events.map((event) => event.fields.event_type)).toEqual([
    "secret_write",
  ])
  expectAdminEvent(events[0], "alice")
  expect(events[0].fields.active_version).toBe(first.version)
  await expectValueGone(page, traffic, events, value)
})

test("writing the app's own secret warns before and after: it applies on restart", async ({
  page,
  lane,
  stream,
  traffic,
}) => {
  const path = uniquePath(OWN_SERVICE_SEGMENT, "WMAH_VAULT_ADMIN_OPERATORS")
  const value = uniqueValue("own")
  await signIn(page, lane.keyedUrl, "alice", "#/write")
  await fillPath(page, path)
  await expect(page.getByTestId("own-secret-warning")).toBeVisible()
  await page.getByLabel("값").fill(value)

  const mark = await stream.mark()
  const written = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/api/secrets")
  )
  await page.getByRole("button", { name: "저장" }).click()
  expect((await (await written).json()).restart_required).toBe(true)
  await expect(page.getByTestId("restart-required")).toContainText("재시작")
  await settle(page)

  const events = await stream.since(mark)
  expect(events.map((event) => event.fields.event_type)).toEqual([
    "secret_write",
  ])
  expectAdminEvent(events[0], "alice")
  expect(events[0].fields.secret_path).toBe(path)
  await expectValueGone(page, traffic, events, value)
})
