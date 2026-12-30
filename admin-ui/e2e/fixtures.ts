// What every spec stands on: the lane, the audit stream read straight from Redis, the
// browser's traffic, and helpers to sign in and to seed secrets through the real API.

import type { ChildProcess } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"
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
import { psql, psqlSession } from "./infra.ts"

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

// --- holding the audit table --------------------------------------------------------------

// auditLock: every wait on pg_locks gives up after LOCK_POLL_TIMEOUT_MS, looking every
// LOCK_POLL_INTERVAL_MS, and fails loudly. PostgreSQL itself ends the holding session once
// it has sat LOCK_HOLD_MAX_MS idle in its transaction — the lane's audit statement timeout
// (lane.ts AUDIT_STATEMENT_TIMEOUT_MS, 15 s) plus a test's own steps — so the table is freed
// even if the holder outlives the fixture.
const LOCK_POLL_TIMEOUT_MS = 10_000
const LOCK_POLL_INTERVAL_MS = 100
const LOCK_HOLD_MAX_MS = 60_000
const AUDIT_TABLE = "vault_audit.audit_events"

/** The backends that hold the audit table's ACCESS EXCLUSIVE lock now. */
function auditTableHolders(): string[] {
  return pgRows(
    `select pid from pg_locks where relation = '${AUDIT_TABLE}'::regclass ` +
      "and mode = 'AccessExclusiveLock' and granted"
  )
}

async function untilHolders(what: string, done: (pids: string[]) => boolean) {
  const deadline = Date.now() + LOCK_POLL_TIMEOUT_MS
  while (!done(auditTableHolders())) {
    if (Date.now() > deadline) {
      throw new Error(`${what} within ${LOCK_POLL_TIMEOUT_MS} ms`)
    }
    await sleep(LOCK_POLL_INTERVAL_MS)
  }
}

/**
 * Holds the audit table so every PostgreSQL read of it waits until the backend's statement
 * timeout cancels it — a real refusal, nothing faked. `release()` may be called any number
 * of times; the fixture calls it once more when the test ends, whatever happened.
 */
export class AuditLock {
  private readonly container: string
  private holder: ChildProcess | null = null
  private pid: string | null = null

  constructor(container: string) {
    this.container = container
  }

  async hold(): Promise<void> {
    if (this.holder !== null) throw new Error("the audit table is already held")
    const holder = psqlSession(this.container)
    this.holder = holder
    let errors = ""
    holder.stderr?.on("data", (chunk) => (errors += String(chunk)))
    holder.stdin?.write(
      `SET idle_in_transaction_session_timeout = '${LOCK_HOLD_MAX_MS}';\n` +
        `BEGIN;\nLOCK TABLE ${AUDIT_TABLE} IN ACCESS EXCLUSIVE MODE;\n`
    )
    try {
      await untilHolders(
        "the audit table lock was not granted",
        (pids) => pids.length === 1
      )
    } catch (error) {
      throw new Error(`${String(error)}; psql said: ${errors || "nothing"}`, {
        cause: error,
      })
    }
    this.pid = auditTableHolders()[0]
  }

  async release(): Promise<void> {
    const holder = this.holder
    const pid = this.pid
    this.holder = null
    this.pid = null
    if (
      holder !== null &&
      holder.exitCode === null &&
      holder.signalCode === null
    ) {
      const exited = new Promise<boolean>((resolve) =>
        holder.once("exit", () => resolve(true))
      )
      holder.stdin?.end("ROLLBACK;\n\\q\n")
      const ended = await Promise.race([
        exited,
        sleep(LOCK_POLL_TIMEOUT_MS).then(() => false),
      ])
      if (!ended) {
        // A holder that lingers: stopped here, and its session ended in PostgreSQL.
        holder.kill("SIGKILL")
        if (pid !== null) pgExec(`select pg_terminate_backend(${pid})`)
      }
    }
    await untilHolders(
      "the audit table lock was not released",
      (pids) => pids.length === 0
    )
  }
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

/**
 * Holds every request `matches` until released; each then goes on to the real backend, as
 * auth.spec.ts holds a read. Nothing is answered for them.
 */
export async function holdReads(page: Page, matches: (url: URL) => boolean) {
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const onward: Promise<void>[] = []
  await page.route(matches, (route) => {
    const next = held.then(() => route.continue())
    onward.push(next)
    return next
  })
  return {
    held: () => onward.length,
    async release() {
      release()
      // Every held read on its way before the route goes: an unroute would answer them.
      await Promise.all(onward)
      await page.unroute(matches)
    },
  }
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
  auditLock: AuditLock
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
  // Test-scoped: a lock a test still holds is released at its end, so no later spec's
  // PostgreSQL read waits on it.
  auditLock: async ({ lane }, use) => {
    const lock = new AuditLock(lane.pgContainer)
    await use(lock)
    await lock.release()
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
