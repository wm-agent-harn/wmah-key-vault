// What every spec stands on: the lane, the audit stream read straight from Redis, the
// browser's traffic, and helpers to sign in and to seed secrets through the real API.

import {
  test as base,
  expect,
  request as playwrightRequest,
  type APIRequestContext,
  type Page,
} from "@playwright/test"
import { createClient } from "redis"

import {
  ADMIN_PROVENANCE,
  BASE_PATH,
  CSRF_HEADER_NAME,
  JSON_MEDIA_TYPE,
  LOGIN_PATH,
  SECRETS_PATH,
} from "../src/lib/constants.ts"
import {
  laneState,
  OPERATORS,
  PATHS_KEY,
  SETTLE_MS,
  STREAM_KEY,
  type LaneState,
  type OperatorName,
} from "./lane.ts"
import { psql } from "./infra.ts"

export { expect }

// --- the audit stream -----------------------------------------------------------------------

export type StreamEntry = { id: string; fields: Record<string, string> }

function redisClient(url: string) {
  return createClient({ url })
}

type RedisClient = ReturnType<typeof redisClient>

/** The vault audit stream, read with the lane's root account — the judge of every spec. */
export class AuditStream {
  private readonly client: RedisClient

  constructor(client: RedisClient) {
    this.client = client
  }

  async length(): Promise<number> {
    return await this.client.xLen(STREAM_KEY)
  }

  /** A position to read "everything after this" from. */
  async mark(): Promise<string> {
    const last = await this.client.xRevRange(STREAM_KEY, "+", "-", { COUNT: 1 })
    return last === null || last.length === 0 ? "0-0" : last[0].id
  }

  async since(mark: string): Promise<StreamEntry[]> {
    const entries = await this.client.xRange(STREAM_KEY, `(${mark}`, "+")
    return (entries ?? []).map((entry) => ({
      id: entry.id,
      fields: { ...entry.message } as Record<string, string>,
    }))
  }

  async pathCount(): Promise<number> {
    return await this.client.sCard(PATHS_KEY)
  }

  async paths(): Promise<string[]> {
    return await this.client.sMembers(PATHS_KEY)
  }

  async hasPath(path: string): Promise<boolean> {
    return (await this.client.sIsMember(PATHS_KEY, path)) === 1
  }
}

/** The fields every event this UI causes must carry. */
export function expectAdminEvent(entry: StreamEntry, actor: OperatorName) {
  expect(entry.fields.provenance, `entry ${entry.id} provenance`).toBe(
    ADMIN_PROVENANCE
  )
  expect(entry.fields.actor, `entry ${entry.id} actor`).toBe(actor)
}

// --- the browser's traffic --------------------------------------------------------------------

export type SentRequest = {
  method: string
  url: string
  headers: Record<string, string>
  at: number
}

export class Traffic {
  readonly requests: SentRequest[] = []
  readonly console: string[] = []

  apiRequests(since = 0): SentRequest[] {
    return this.requests.filter(
      (request) =>
        request.at >= since &&
        new URL(request.url).pathname.startsWith(`${BASE_PATH}/`) &&
        !new URL(request.url).pathname.startsWith(`${BASE_PATH}/assets/`)
    )
  }
}

// --- seeding through the real API --------------------------------------------------------------

export type ApiSession = { context: APIRequestContext; csrf: string }

export async function apiSignIn(
  baseURL: string,
  user: OperatorName
): Promise<ApiSession> {
  const context = await playwrightRequest.newContext({ baseURL })
  const response = await context.post(LOGIN_PATH, {
    data: { user, password: OPERATORS[user] },
  })
  expect(response.status(), await response.text()).toBe(200)
  return { context, csrf: (await response.json()).csrf }
}

export type Written = { path: string; version: string; is_active: boolean }

export async function apiWrite(
  api: ApiSession,
  path: string,
  value: string,
  activate: boolean
): Promise<Written> {
  const response = await api.context.post(SECRETS_PATH, {
    data: { path, value, activate },
    headers: { [CSRF_HEADER_NAME]: api.csrf, "content-type": JSON_MEDIA_TYPE },
  })
  expect(response.status(), await response.text()).toBe(200)
  return await response.json()
}

/** An env no other spec (or earlier run against the same lane) uses. */
function uniqueEnv(): string {
  return `e2e-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

/** A path no other spec (or earlier run against the same lane) uses. */
export function uniquePath(service: string, name = "TOKEN"): string {
  return `${uniqueEnv()}/${service}/${name}`
}

// The inventory lists every path under its group, env/service (views/inventory.tsx).
export type Group = { env: string; service: string; key: string }

/** An inventory group no other spec uses: paths made with pathIn share it. */
export function uniqueGroup(service: string): Group {
  const env = uniqueEnv()
  return { env, service, key: `${env}/${service}` }
}

export function pathIn(group: Group, name: string): string {
  return `${group.key}/${name}`
}

/** The inventory group a path is listed under: its env and service. */
export function groupKeyOf(path: string): string {
  return path.split("/").slice(0, 2).join("/")
}

/** A value that cannot occur anywhere by accident, so "absent" is a real check. */
export function uniqueValue(label: string): string {
  return `e2e-${label}-${crypto.randomUUID()}`
}

export function pgRows(sql: string): string[] {
  const output = psql(laneState().pgContainer, sql)
  return output === "" ? [] : output.split("\n")
}

/** Runs a statement on the lane's PostgreSQL — for rows a spec adds itself (nothing projects
 * the stream into PostgreSQL during the lane) and deletes again when it is done. */
export function pgExec(sql: string): void {
  psql(laneState().pgContainer, sql)
}

// --- the UI ---------------------------------------------------------------------------------

export function appUrl(baseURL: string, hash = ""): string {
  return `${baseURL}${BASE_PATH}/${hash}`
}

export async function signIn(
  page: Page,
  baseURL: string,
  user: OperatorName,
  hash = ""
) {
  await page.goto(appUrl(baseURL, hash))
  await page.getByLabel("운영자").fill(user)
  await page.getByLabel("비밀번호").fill(OPERATORS[user])
  await page.getByRole("button", { name: "로그인" }).click()
  await expect(page.getByTestId("signed-in-user")).toHaveText(user)
}

/** Opens the inventory group holding `path`, unless it is open, and waits until its rows
 * have finished opening. */
export async function expandGroupOf(page: Page, path: string) {
  const key = groupKeyOf(path)
  const toggle = page.locator(`tr[data-group="${key}"] button[aria-expanded]`)
  if ((await toggle.getAttribute("aria-expanded")) === "false") {
    await toggle.click()
  }
  await expect(page.locator(`tr[data-path="${path}"]`)).toBeVisible()
  await expect
    .poll(() =>
      page
        .locator(`tr[data-group-of="${key}"]`)
        .evaluateAll(
          (rows) =>
            rows
              .flatMap((row) => row.getAnimations({ subtree: true }))
              .filter((animation) => animation.playState === "running").length
        )
    )
    .toBe(0)
}

/** Opens every inventory group with 모두 펼치기. */
export async function expandAllGroups(page: Page) {
  await page.getByRole("button", { name: "모두 펼치기" }).click()
  await expect(
    page.locator('tr[data-group][data-expanded="false"]')
  ).toHaveCount(0)
}

// The open alert dialog's text, sampled while it closes (traceDialogWhileClosing).
export type DialogSample = { closing: boolean; texts: (string | null)[] }
type DialogTrace = { samples: DialogSample[]; gone: boolean }
const DIALOG_TRACE = "__e2eDialogTrace"

/**
 * Samples the text of each of `selectors` inside the open alert dialog now and on every
 * DOM change after it, until the dialog leaves the DOM — so a frame of the closing
 * animation that shows something else is caught. Install it before closing the dialog;
 * the function it returns waits for the dialog to be gone and gives the samples.
 */
export async function traceDialogWhileClosing(
  page: Page,
  selectors: string[]
): Promise<() => Promise<DialogSample[]>> {
  await page.evaluate(
    ({ key, selectors }) => {
      const dialog = document.querySelector('[role="alertdialog"]')
      if (dialog === null) throw new Error("no alert dialog is open")
      const trace: DialogTrace = { samples: [], gone: false }
      Reflect.set(window, key, trace)
      const sample = () =>
        trace.samples.push({
          // Base UI marks the popup data-closed while it animates out.
          closing: dialog.hasAttribute("data-closed"),
          texts: selectors.map(
            (selector) => dialog.querySelector(selector)?.textContent ?? null
          ),
        })
      sample()
      const observer = new MutationObserver(() => {
        if (!dialog.isConnected) {
          trace.gone = true
          observer.disconnect()
        } else sample()
      })
      observer.observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
      })
    },
    { key: DIALOG_TRACE, selectors }
  )
  return async () => {
    await page.waitForFunction(
      (key) => (Reflect.get(window, key) as DialogTrace).gone,
      DIALOG_TRACE
    )
    return await page.evaluate(
      (key) => (Reflect.get(window, key) as DialogTrace).samples,
      DIALOG_TRACE
    )
  }
}

/** Lets a request that should NOT have happened have the time to happen. */
export async function settle(page: Page) {
  await page.waitForTimeout(SETTLE_MS)
}

// --- the fixture -----------------------------------------------------------------------------

type Fixtures = {
  lane: LaneState
  stream: AuditStream
  traffic: Traffic
}

export const test = base.extend<Fixtures>({
  lane: async ({}, use) => {
    await use(laneState())
  },
  stream: async ({ lane }, use) => {
    const client = redisClient(lane.redisRootUrl)
    await client.connect()
    await use(new AuditStream(client))
    await client.close()
  },
  // Every test records what the browser sent and logged, and ends on two rules that hold
  // everywhere: nothing is ever sent with DELETE, and every state change carries the CSRF
  // token (sign-in excepted — it is how a token is obtained).
  traffic: [
    async ({ page }, use) => {
      const traffic = new Traffic()
      page.on("request", (request) => {
        traffic.requests.push({
          method: request.method(),
          url: request.url(),
          headers: request.headers(),
          at: Date.now(),
        })
      })
      page.on("console", (message) => traffic.console.push(message.text()))
      page.on("pageerror", (error) => traffic.console.push(String(error)))
      await use(traffic)
      expect(
        traffic.requests.filter((request) => request.method === "DELETE"),
        "a DELETE was sent"
      ).toEqual([])
      const unprotected = traffic
        .apiRequests()
        .filter(
          (request) =>
            request.method !== "GET" &&
            new URL(request.url).pathname !== LOGIN_PATH
        )
        .filter((request) => !request.headers[CSRF_HEADER_NAME])
        .map((request) => `${request.method} ${new URL(request.url).pathname}`)
      expect(
        unprotected,
        "state-changing requests without the CSRF header"
      ).toEqual([])
    },
    { auto: true },
  ],
})
