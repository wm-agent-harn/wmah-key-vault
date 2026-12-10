import type { Page, Request } from "@playwright/test"

import type { AuditPage } from "../src/lib/api-types.ts"
import {
  AUDIT_DEFAULT_PRESET,
  AUDIT_OPEN_UNTIL_STEP_SECONDS,
  AUDIT_PAGE_SIZE,
  AUDIT_PATH,
  AUDIT_PRESETS,
  DISPLAY_TIME_ZONE,
  DISPLAY_TIME_ZONE_LABEL,
} from "../src/lib/constants.ts"
import {
  browserTimeZone,
  kstInputValue,
  kstTimestamp,
  NON_KST_ZONE,
} from "./kst.ts"
import { SEED_PAGER_ROWS, SEED_PATHS, SEED_REVEAL_REASON } from "./seed.ts"
import {
  apiSignIn,
  apiWrite,
  expect,
  pgRows,
  settle,
  signIn,
  test,
  uniquePath,
  uniqueValue,
} from "./fixtures.ts"

const MS_PER_SECOND = 1000

async function rowIds(page: Page): Promise<string[]> {
  return await page
    .locator("tr[data-entry-id]")
    .evaluateAll((rows) =>
      rows.map((row) => row.getAttribute("data-entry-id") ?? "")
    )
}

/** A table read: the search itself, never another path under it. */
function isSearch(request: Request): boolean {
  return new URL(request.url()).pathname === AUDIT_PATH
}

async function choose(page: Page, label: string, option: string) {
  await page.getByRole("combobox", { name: label }).click()
  await page.getByRole("option", { name: option, exact: true }).click()
}

async function choosePreset(page: Page, label: string) {
  await page
    .getByRole("group", { name: "기간" })
    .getByRole("button", { name: label, exact: true })
    .click()
}

type Conditions = Partial<
  Record<
    "env" | "service" | "path" | "actor" | "action" | "operation" | "result",
    string
  >
>

const CHOICE_LABELS = {
  action: "action (event_type)",
  operation: "operation",
  result: "result (outcome)",
} as const

/** Opens "필터 추가", sets the given conditions and searches. */
async function addFilters(page: Page, conditions: Conditions) {
  const toggle = page.getByRole("button", { name: "필터 추가" })
  if ((await toggle.getAttribute("aria-expanded")) !== "true")
    await toggle.click()
  const editor = page.getByRole("form", { name: "필터 추가" })
  for (const [field, value] of Object.entries(conditions)) {
    if (field in CHOICE_LABELS)
      await choose(
        page,
        CHOICE_LABELS[field as keyof typeof CHOICE_LABELS],
        value
      )
    else await editor.getByLabel(field, { exact: true }).fill(value)
  }
  await editor.getByRole("button", { name: "검색", exact: true }).click()
}

function bounds(request: Request) {
  const url = new URL(request.url())
  return {
    since: url.searchParams.get("since") ?? "",
    until: url.searchParams.get("until") ?? "",
  }
}

function presetOf(id: string) {
  const preset = AUDIT_PRESETS.find((item) => item.id === id)
  if (preset === undefined) throw new Error(`no preset ${id}`)
  return preset
}

test("keyset pages walk the PostgreSQL order without repeats or gaps, and read nothing from the vault", async ({
  page,
  lane,
  stream,
}) => {
  // The pager rows pair up on occurred_at, so stream_entry_id alone orders each pair —
  // and the page boundary falls inside a pair.
  expect(SEED_PAGER_ROWS).toBeGreaterThan(AUDIT_PAGE_SIZE)
  const expected = pgRows(
    `select stream_entry_id from vault_audit.audit_events where secret_path = '${SEED_PATHS.pager}' ` +
      "order by occurred_at desc, stream_entry_id desc"
  )
  expect(expected).toHaveLength(SEED_PAGER_ROWS)

  await signIn(page, lane.keyedUrl, "alice", "#/audit")
  await expect(page.getByTestId("audit-row-count")).not.toHaveText("0")
  const before = await stream.length()
  await addFilters(page, { path: SEED_PATHS.pager })
  await expect(page.getByTestId("audit-row-count")).toHaveText(
    String(AUDIT_PAGE_SIZE)
  )
  expect(await rowIds(page)).toEqual(expected.slice(0, AUDIT_PAGE_SIZE))
  const readAt = page.getByTestId("last-read").locator("time")
  const firstRead = await readAt.getAttribute("datetime")
  expect(firstRead).not.toBeNull()

  await page.getByRole("button", { name: "더 보기" }).click()
  await expect(page.getByTestId("audit-row-count")).toHaveText(
    String(SEED_PAGER_ROWS)
  )
  expect(await rowIds(page)).toEqual(expected)
  await expect(page.getByRole("button", { name: "더 보기" })).toHaveCount(0)
  // An older page of the same search: the screen was read when its first page was.
  await expect(readAt).toHaveAttribute("datetime", firstRead ?? "")

  // Audit search reads PostgreSQL only: the vault audit stream did not move.
  await settle(page)
  expect(await stream.length()).toBe(before)
})

test("opening 감사 applies the last 24 hours and states the window above the results", async ({
  page,
  lane,
}) => {
  const preset = presetOf(AUDIT_DEFAULT_PRESET)
  const span = preset.seconds * MS_PER_SECOND
  const step = preset.stepSeconds * MS_PER_SECOND
  const t0 = Date.now()
  const first = page.waitForRequest(isSearch)
  await signIn(page, lane.keyedUrl, "alice", "#/audit")
  const { since, until } = bounds(await first)
  const t1 = Date.now()
  expect(since).toMatch(/Z$/)
  expect(until).toMatch(/Z$/)
  expect(Date.parse(since)).toBeLessThanOrEqual(t1 - span)
  expect(Date.parse(until)).toBeGreaterThanOrEqual(t0)
  expect([span, span + step]).toContain(Date.parse(until) - Date.parse(since))

  await expect(
    page.getByRole("button", { name: preset.label, exact: true })
  ).toHaveAttribute("aria-pressed", "true")
  const applied = page.getByTestId("audit-applied")
  await expect(applied).toHaveAttribute("data-since", since)
  await expect(applied).toHaveAttribute("data-until", until)
  // The bounds as text, in KST whatever the browser's zone (lib/format.ts formatTimestamp).
  for (const iso of [since, until]) {
    await expect(applied).toContainText(kstTimestamp(iso))
  }
  await expect(applied).toContainText(`(${DISPLAY_TIME_ZONE_LABEL})`)
  await expect(applied).toContainText(preset.label)
  await expect(applied).toContainText("조건 없음")
  await expect(applied).toContainText("모두 만족")
})

test("filters narrow the search inside the window, and keyless access is highlighted", async ({
  page,
  lane,
}) => {
  await signIn(page, lane.keyedUrl, "alice", "#/audit")
  await expect(page.getByTestId("audit-row-count")).not.toHaveText("0")

  // The default 24 hours leaves out the CLI read from 30 hours ago (F10)…
  const old = page.locator('tr[data-entry-id="s-old-cli"]')
  const inDay = page.waitForRequest(isSearch)
  await addFilters(page, { action: "read_access", path: SEED_PATHS.demo })
  const day = bounds(await inDay)
  const dayRows = pgRows(
    `select count(*) from vault_audit.audit_events where event_type = 'read_access' ` +
      `and secret_path = '${SEED_PATHS.demo}' and occurred_at >= '${day.since}' and occurred_at < '${day.until}'`
  )
  await expect(page.getByTestId("audit-row-count")).toHaveText(dayRows[0])
  await expect(old).toHaveCount(0)

  // …which 7일 holds, as it holds every row the lane has: compared with the whole table.
  await choosePreset(page, "7일")
  await expect(old).toHaveCount(1)
  const expected = pgRows(
    `select stream_entry_id || ':' || coalesce(provenance, '') || ':' || coalesce(can_decrypt::text, '') ` +
      `from vault_audit.audit_events where event_type = 'read_access' and secret_path = '${SEED_PATHS.demo}' ` +
      "order by occurred_at desc, stream_entry_id desc"
  )
  await expect(page.getByTestId("audit-row-count")).toHaveText(
    String(expected.length)
  )
  for (const line of expected) {
    const [id, provenance, canDecrypt] = line.split(":")
    const row = page.locator(`tr[data-entry-id="${id}"]`)
    if (canDecrypt !== "false")
      await expect(row).not.toHaveAttribute("data-keyless")
    else
      await expect(row).toHaveAttribute(
        "data-keyless",
        provenance === "admin_ui" ? "keyless-admin" : "keyless"
      )
  }
  // The seed has both kinds on this path, so both branches above ran.
  await expect(page.locator('tr[data-keyless="keyless"]')).not.toHaveCount(0)
  await expect(
    page.locator('tr[data-keyless="keyless-admin"]')
  ).not.toHaveCount(0)
})

test("conditions show as chips: removing one searches without it, and 초기화 returns to 24 hours", async ({
  page,
  lane,
}) => {
  await signIn(page, lane.keyedUrl, "alice", "#/audit")
  await expect(page.getByTestId("audit-row-count")).not.toHaveText("0")

  await addFilters(page, { actor: "alice", operation: "reveal" })
  await expect(page.getByTestId("audit-row-count")).toHaveText("1")
  await expect(page.locator('tr[data-entry-id="s-rev-1"]')).toContainText(
    SEED_REVEAL_REASON
  )
  const chips = page.getByTestId("audit-chip")
  await expect(chips).toHaveCount(2)
  expect(
    await chips.evaluateAll((items) =>
      items.map((item) => item.getAttribute("data-field"))
    )
  ).toEqual(["actor", "operation"])
  await expect(page.getByTestId("audit-applied")).toContainText(
    "actor = alice · operation = reveal"
  )

  const searched = page.waitForRequest(isSearch)
  await page.getByRole("button", { name: "operation 조건 지우기" }).click()
  const request = await searched
  const url = new URL(request.url())
  expect(url.searchParams.get("actor")).toBe("alice")
  expect(url.searchParams.has("operation")).toBe(false)
  const { since, until } = bounds(request)
  const byAlice = pgRows(
    `select count(*) from vault_audit.audit_events where actor = 'alice' ` +
      `and occurred_at >= '${since}' and occurred_at < '${until}'`
  )
  expect(Number(byAlice[0])).toBeGreaterThan(1)
  await expect(page.getByTestId("audit-row-count")).toHaveText(byAlice[0])
  await expect(chips).toHaveCount(1)

  // Away from the default first, so 초기화 has a window to restore.
  await choosePreset(page, "7일")
  await page.getByRole("button", { name: "초기화" }).click()
  await expect(chips).toHaveCount(0)
  const preset = presetOf(AUDIT_DEFAULT_PRESET)
  await expect(
    page.getByRole("button", { name: preset.label, exact: true })
  ).toHaveAttribute("aria-pressed", "true")
  await expect(
    page.getByRole("button", { name: "7일", exact: true })
  ).toHaveAttribute("aria-pressed", "false")
  await expect(page.getByTestId("audit-applied")).toContainText("조건 없음")
})

test("a row opens to every field the API returned, and an activation states its transition", async ({
  page,
  lane,
}) => {
  // A value written in this lane, to prove it is nowhere in what the rows show.
  const bob = await apiSignIn(lane.keyedUrl, "bob")
  const value = uniqueValue("audit-raw")
  await apiWrite(bob, uniquePath("wmah-audit-raw"), value, true)
  await bob.context.dispose()

  await signIn(page, lane.keyedUrl, "alice", "#/audit")
  await expect(page.getByTestId("audit-row-count")).not.toHaveText("0")
  const answered = page.waitForResponse(
    (response) =>
      isSearch(response.request()) &&
      new URL(response.url()).searchParams.get("path") === SEED_PATHS.demo
  )
  await addFilters(page, { path: SEED_PATHS.demo })
  const body = (await (await answered).json()) as AuditPage
  const item = body.items.find((entry) => entry.stream_entry_id === "s-demo-2")
  if (item === undefined) throw new Error("s-demo-2 is not in the response")

  const row = page.locator('tr[data-entry-id="s-demo-2"]')
  const toggle = row.getByRole("button", { name: "원본 보기" })
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  const before = await rowIds(page)
  await toggle.click()
  await expect(toggle).toHaveAttribute("aria-expanded", "true")
  const detail = page.locator('tr[data-entry-detail="s-demo-2"]')
  const raw = detail.getByTestId("audit-raw")
  await expect(raw).toBeVisible()
  expect(await raw.locator("dt").allTextContents()).toEqual(Object.keys(item))
  expect(await raw.locator("dd").allTextContents()).toEqual(
    Object.values(item).map((field) =>
      field === null ? "null" : String(field)
    )
  )
  await expect(detail.getByTestId("audit-transition")).toHaveText("(없음) → v1")
  // The detail row is not an event row.
  expect(await rowIds(page)).toEqual(before)
  expect(await detail.innerHTML()).not.toContain(value)
  expect(await page.content()).not.toContain(value)

  // A write has no transition line.
  await page
    .locator('tr[data-entry-id="s-demo-1"]')
    .getByRole("button", { name: "원본 보기" })
    .click()
  const write = page.locator('tr[data-entry-detail="s-demo-1"]')
  await expect(write.getByTestId("audit-raw")).toBeVisible()
  await expect(write.getByTestId("audit-transition")).toHaveCount(0)

  // A new search starts with every row closed.
  await choosePreset(page, "7일")
  await expect(page.locator('tr[data-entry-id="s-demo-2"]')).toBeVisible()
  await expect(page.locator("tr[data-entry-detail]")).toHaveCount(0)
})

// The browser runs outside KST here, so a datetime-local value read on the browser's own
// clock would send another instant — on a KST host too.
test.describe("직접 지정 outside KST", () => {
  test.use({ timezoneId: NON_KST_ZONE })

  test("a time window is sent with its offset and bounds the rows", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/audit")
    expect(await browserTimeZone(page)).not.toBe(DISPLAY_TIME_ZONE)
    await expect(page.getByTestId("audit-row-count")).not.toHaveText("0")
    // datetime-local inputs are read as KST wall clocks (common rule 8), whatever zone the
    // browser is in: the request must carry the instants they name, with an offset.
    const minuteAgo = (minutes: number) =>
      Math.floor((Date.now() - minutes * 60_000) / 60_000) * 60_000
    const [sinceAt, untilAt] = [minuteAgo(95), minuteAgo(55)]
    await choosePreset(page, "직접 지정")
    // ... and say so beside them.
    for (const label of [
      `since (이후, ${DISPLAY_TIME_ZONE_LABEL})`,
      `until (이전, ${DISPLAY_TIME_ZONE_LABEL})`,
    ]) {
      await expect(page.getByLabel(label, { exact: true })).toBeVisible()
    }
    await page.getByLabel("since").fill(kstInputValue(sinceAt))
    await page.getByLabel("until").fill(kstInputValue(untilAt))
    const searched = page.waitForRequest(isSearch)
    await page.getByRole("button", { name: "기간 적용" }).click()
    const { since, until } = bounds(await searched)
    expect(since).toBe(new Date(sinceAt).toISOString())
    expect(until).toBe(new Date(untilAt).toISOString())
    const expected = pgRows(
      `select stream_entry_id from vault_audit.audit_events where occurred_at >= '${since}' ` +
        `and occurred_at < '${until}' order by occurred_at desc, stream_entry_id desc`
    )
    expect(expected.length).toBeGreaterThan(0)
    await expect(page.getByTestId("audit-row-count")).toHaveText(
      String(expected.length)
    )
    expect(await rowIds(page)).toEqual(expected)

    // An empty until ends at the end of the minute 기간 적용 was pressed in, and says so.
    await page.getByLabel("until").fill("")
    const pressedAt = Date.now()
    const open = page.waitForRequest(isSearch)
    await page.getByRole("button", { name: "기간 적용" }).click()
    const resolved = bounds(await open)
    expect(resolved.since).toBe(since)
    expect(resolved.until).toMatch(/Z$/)
    expect(
      Date.parse(resolved.until) %
        (AUDIT_OPEN_UNTIL_STEP_SECONDS * MS_PER_SECOND)
    ).toBe(0)
    expect(Date.parse(resolved.until)).toBeGreaterThanOrEqual(pressedAt)
    await expect(page.getByTestId("audit-applied")).toContainText(
      "(적용 시각 기준)"
    )
  })

  test("a 직접 지정 value it cannot read is refused on its field, and nothing is searched", async ({
    page,
    lane,
    traffic,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/audit")
    expect(await browserTimeZone(page)).not.toBe(DISPLAY_TIME_ZONE)
    await expect(page.getByTestId("audit-row-count")).not.toHaveText("0")
    await choosePreset(page, "직접 지정")
    const since = page.getByLabel("since")
    const until = page.getByLabel("until")
    // A five-digit year: the browser takes it, no instant here has it.
    await since.fill("20261-01-01T00:00")
    await expect(since).toHaveValue("20261-01-01T00:00")
    await until.fill("")

    const pressedAt = Date.now()
    await page.getByRole("button", { name: "기간 적용" }).click()
    const refusal = page
      .getByRole("form", { name: "직접 지정 기간" })
      .getByRole("alert")
    await expect(refusal).toHaveText(
      "날짜와 시각으로 읽을 수 없습니다. 연도는 네 자리, 날짜는 그 달에 있는 날이어야 합니다."
    )
    await expect(since).toHaveAttribute("aria-invalid", "true")
    await expect(until).not.toHaveAttribute("aria-invalid")
    await expect(since).toHaveAccessibleDescription(await refusal.innerText())
    await settle(page)
    const audit = (from: number) =>
      traffic
        .apiRequests(from)
        .filter((request) =>
          new URL(request.url).pathname.startsWith(AUDIT_PATH)
        )
    expect(audit(pressedAt)).toEqual([])

    // A value it can read searches as usual, and the refusal goes.
    const sinceAt = Math.floor((Date.now() - 95 * 60_000) / 60_000) * 60_000
    await since.fill(kstInputValue(sinceAt))
    const searched = page.waitForRequest(isSearch)
    await page.getByRole("button", { name: "기간 적용" }).click()
    expect(bounds(await searched).since).toBe(new Date(sinceAt).toISOString())
    await expect(refusal).toHaveCount(0)
    await expect(since).not.toHaveAttribute("aria-invalid")
  })
})
