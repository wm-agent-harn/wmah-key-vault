import type { Page } from "@playwright/test"

import { AUDIT_PAGE_SIZE } from "../src/lib/constants.ts"
import { SEED_PAGER_ROWS, SEED_PATHS, SEED_REVEAL_REASON } from "./seed.ts"
import { expect, pgRows, settle, signIn, test } from "./fixtures.ts"

async function rowIds(page: Page): Promise<string[]> {
  return await page
    .locator("tr[data-entry-id]")
    .evaluateAll((rows) =>
      rows.map((row) => row.getAttribute("data-entry-id") ?? "")
    )
}

async function choose(page: Page, label: string, option: string) {
  await page.getByRole("combobox", { name: label }).click()
  await page.getByRole("option", { name: option, exact: true }).click()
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
  await page.getByLabel("path").fill(SEED_PATHS.pager)
  await page.getByRole("button", { name: "검색", exact: true }).click()
  await expect(page.getByTestId("audit-row-count")).toHaveText(
    String(AUDIT_PAGE_SIZE)
  )
  expect(await rowIds(page)).toEqual(expected.slice(0, AUDIT_PAGE_SIZE))

  await page.getByRole("button", { name: "더 보기" }).click()
  await expect(page.getByTestId("audit-row-count")).toHaveText(
    String(SEED_PAGER_ROWS)
  )
  expect(await rowIds(page)).toEqual(expected)
  await expect(page.getByRole("button", { name: "더 보기" })).toHaveCount(0)

  // Audit search reads PostgreSQL only: the vault audit stream did not move.
  await settle(page)
  expect(await stream.length()).toBe(before)
})

test("filters narrow the search, and keyless access is highlighted", async ({
  page,
  lane,
}) => {
  await signIn(page, lane.keyedUrl, "alice", "#/audit")
  await expect(page.getByTestId("audit-row-count")).not.toHaveText("0")

  await page.getByLabel("actor").fill("alice")
  await choose(page, "operation", "reveal")
  await page.getByRole("button", { name: "검색", exact: true }).click()
  await expect(page.getByTestId("audit-row-count")).toHaveText("1")
  await expect(page.locator('tr[data-entry-id="s-rev-1"]')).toContainText(
    SEED_REVEAL_REASON
  )

  await page.getByRole("button", { name: "초기화" }).click()
  await choose(page, "action (event_type)", "read_access")
  await page.getByLabel("path").fill(SEED_PATHS.demo)
  await page.getByRole("button", { name: "검색", exact: true }).click()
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

test("a time window is sent with its offset and bounds the rows", async ({
  page,
  lane,
}) => {
  await signIn(page, lane.keyedUrl, "alice", "#/audit")
  // datetime-local inputs take the browser's local time; the window is built from the
  // page's own clock and zone, and the request is checked for the offset it must carry.
  const range = await page.evaluate(() => {
    const local = (offsetMinutes: number) => {
      const at = new Date(Date.now() - offsetMinutes * 60_000)
      const pad = (n: number) => String(n).padStart(2, "0")
      return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`
    }
    return { since: local(95), until: local(55) }
  })
  await page.getByLabel("since").fill(range.since)
  await page.getByLabel("until").fill(range.until)
  const searched = page.waitForRequest(
    (request) =>
      request.url().includes("/api/audit") && request.url().includes("since=")
  )
  await page.getByRole("button", { name: "검색", exact: true }).click()
  const url = new URL((await searched).url())
  expect(url.searchParams.get("since")).toMatch(/Z$/)
  expect(url.searchParams.get("until")).toMatch(/Z$/)
  const expected = pgRows(
    `select stream_entry_id from vault_audit.audit_events where occurred_at >= '${url.searchParams.get("since")}' ` +
      `and occurred_at < '${url.searchParams.get("until")}' order by occurred_at desc, stream_entry_id desc`
  )
  expect(expected.length).toBeGreaterThan(0)
  await expect(page.getByTestId("audit-row-count")).toHaveText(
    String(expected.length)
  )
  expect(await rowIds(page)).toEqual(expected)
})
