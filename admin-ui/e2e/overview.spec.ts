import type { Page, Request, Response } from "@playwright/test"

import type { Overview } from "../src/lib/api-types.ts"
import {
  ADMIN_PROVENANCE,
  AUDIT_BUCKETS_PATH,
  AUDIT_DEFAULT_PRESET,
  AUDIT_PATH,
  AUDIT_PRESETS,
  OVERVIEW_PATH,
  OVERVIEW_WINDOW_HOURS,
  OWN_SERVICE_SEGMENT,
} from "../src/lib/constants.ts"
import { kstInputValue } from "./kst.ts"
import { SEED_EXPECTED, SEED_PATHS } from "./seed.ts"
import {
  apiSignIn,
  apiWrite,
  expect,
  expectAdminEvent,
  pgRows,
  settle,
  signIn,
  test,
  uniquePath,
  uniqueValue,
} from "./fixtures.ts"

// Every figure the overview showed before the ledger (#106 keeps them all), and the ones
// the ledger adds; the master-key source is text.
const NUMERIC_KPIS = [
  "secrets",
  "services",
  "versions",
  "without-active",
  "own-secrets",
  "keyless",
  "keyless-admin-ui",
  "read-access",
  "keyed",
  "unobserved",
  "denied",
  "decrypt-failures",
  "audit-total",
  "lifecycle",
  "access",
  "own-secret-writes",
  "keyless-total",
  "keyless-admin-ui-total",
  "read-access-total",
  "keyed-total",
  "unobserved-total",
  "denied-24h",
  "decrypt-failures-24h",
]

const LEDGER_ORDER = [
  "keyless",
  "denied",
  "decrypt-failures",
  "read-access",
  "keyed",
  "unobserved",
  "keyless-admin-ui",
  "audit-total",
]

// The rows whose 24-hour figure an audit search reproduces: one action each (kv#112).
const LINKED = [
  {
    row: "denied",
    label: "권한 거부 (permission_denied)",
    kpi: "denied-24h",
    action: "permission_denied",
  },
  {
    row: "decrypt-failures",
    label: "복호화 실패 (decrypt_failure)",
    kpi: "decrypt-failures-24h",
    action: "decrypt_failure",
  },
  {
    row: "read-access",
    label: "읽기 접근 (read_access)",
    kpi: "read-access",
    action: "read_access",
  },
]

const MS_PER_SECOND = 1000
const MS_PER_HOUR = 3_600_000

function isOverview(response: Response): boolean {
  return new URL(response.url()).pathname === OVERVIEW_PATH
}

function isSearch(request: Request): boolean {
  return new URL(request.url()).pathname === AUDIT_PATH
}

function isBuckets(request: Request): boolean {
  return new URL(request.url()).pathname === AUDIT_BUCKETS_PATH
}

function sent(request: Request) {
  const params = new URL(request.url()).searchParams
  return {
    since: params.get("since") ?? "",
    until: params.get("until") ?? "",
    action: params.get("action"),
  }
}

/** Signs in on the overview and returns the overview body it was drawn from. */
async function openOverview(page: Page, baseURL: string): Promise<Overview> {
  const answered = page.waitForResponse(isOverview)
  await signIn(page, baseURL, "alice", "#/overview")
  return (await (await answered).json()) as Overview
}

function presetOf(id: string) {
  const preset = AUDIT_PRESETS.find((item) => item.id === id)
  if (preset === undefined) throw new Error(`no preset ${id}`)
  return preset
}

async function hash(page: Page): Promise<string> {
  return await page.evaluate(() => window.location.hash)
}

test.describe("overview", () => {
  test.beforeAll(async ({ lane }) => {
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    await apiWrite(
      bob,
      uniquePath("wmah-overview"),
      uniqueValue("overview"),
      true
    )
    await apiWrite(
      bob,
      uniquePath(OWN_SERVICE_SEGMENT, "WMAH_VAULT_ADMIN_SESSION_KEY"),
      uniqueValue("own"),
      false
    )
    await bob.context.dispose()
  })

  test("counts secrets from the Redis inventory, not from the audit log", async ({
    page,
    lane,
    stream,
  }) => {
    // Precondition that makes the check able to fail: the audit log names a path Redis
    // does not hold, so a count rebuilt from it would differ from the Redis count.
    expect(await stream.hasPath(SEED_PATHS.ghost)).toBe(false)
    const fromAudit = pgRows(
      "select count(distinct secret_path) from vault_audit.audit_events where is_lifecycle and event_type = 'secret_write'"
    )
    // The lane has no sink, so writes by other specs reach Redis but never this table; the
    // two counts can then meet by chance (e.g. when only some specs ran). One more path in
    // Redis alone keeps them apart, whatever ran before.
    if (Number(fromAudit[0]) === (await stream.pathCount())) {
      const bob = await apiSignIn(lane.keyedUrl, "bob")
      await apiWrite(
        bob,
        uniquePath("wmah-overview"),
        uniqueValue("apart"),
        false
      )
      await bob.context.dispose()
    }
    const mark = await stream.mark()
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    const secrets = page.locator('[data-kpi="secrets"]')
    await expect(secrets).toBeVisible()
    const inRedis = await stream.pathCount()
    expect(inRedis).toBeGreaterThan(0)
    expect(Number(fromAudit[0])).not.toBe(inRedis)
    await expect(secrets).toHaveText(String(inRedis))

    // The inventory behind those figures was read with one list and one inspect per path,
    // each recorded as alice through this app.
    await settle(page)
    const events = await stream.since(mark)
    expect(
      events.filter((event) => event.fields.operation === "list")
    ).toHaveLength(1)
    expect(
      events.filter((event) => event.fields.operation === "inspect")
    ).toHaveLength(inRedis)
    for (const event of events) expectAdminEvent(event, "alice")
  })

  test("shows keyless access without this app's reads, and this app's reads apart", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    await expect(page.locator('[data-kpi="keyless"]')).toHaveText(
      String(SEED_EXPECTED.keyless24h)
    )
    await expect(page.locator('[data-kpi="keyless-admin-ui"]')).toHaveText(
      String(SEED_EXPECTED.keylessAdminUi24h)
    )
    await expect(page.locator('[data-kpi="master-key-source"]')).toHaveText(
      "dev"
    )
  })

  test("is one ledger whose verdicts read the last 24 hours", async ({
    page,
    lane,
  }) => {
    const { audit_window: window } = await openOverview(page, lane.keyedUrl)
    const rows = page.locator("tr[data-ledger]")
    await expect(rows).toHaveCount(LEDGER_ORDER.length)
    await expect(page.locator("table:has(tr[data-ledger])")).toHaveCount(1)
    expect(
      await rows.evaluateAll((items) =>
        items.map((item) => item.getAttribute("data-ledger"))
      )
    ).toEqual(LEDGER_ORDER)

    // The seed's two CLI reads without the key are a finding…
    const keyless = page.locator('tr[data-ledger="keyless"]')
    await expect(keyless).toHaveAttribute("data-verdict", "risk")
    await expect(keyless.locator('[data-status="risk"]')).toHaveText(
      "확인 필요"
    )
    // …no decryption failed, the clear verdict…
    const failures = page.locator('tr[data-ledger="decrypt-failures"]')
    await expect(failures).toHaveAttribute("data-verdict", "ok")
    await expect(failures.locator('[data-status="ok"]')).toHaveText(
      `최근 ${OVERVIEW_WINDOW_HOURS}시간 없음`
    )
    // …and this app's own keyless reads are expected.
    await expect(
      page.locator('tr[data-ledger="keyless-admin-ui"]')
    ).toHaveAttribute("data-verdict", "neutral")

    for (const kpi of NUMERIC_KPIS) {
      await expect(page.locator(`[data-kpi="${kpi}"]`), kpi).toHaveText(/^\d+$/)
    }
    await expect(page.locator('[data-kpi="master-key-source"]')).toHaveText(
      "dev"
    )
    // The all-time and windowed figures are PostgreSQL's own counts — the windowed one
    // over the window the overview says it counted, [since, until).
    const [keylessTotal, denied24h] = pgRows(
      "select count(*) filter (where can_decrypt is false " +
        `and provenance is distinct from '${ADMIN_PROVENANCE}'), ` +
        "count(*) filter (where event_type = 'permission_denied' " +
        `and occurred_at >= '${window.since}' and occurred_at < '${window.until}') ` +
        "from vault_audit.audit_events"
    )[0].split("|")
    await expect(page.locator('[data-kpi="keyless-total"]')).toHaveText(
      keylessTotal
    )
    await expect(page.locator('[data-kpi="denied-24h"]')).toHaveText(denied24h)
    expect(Number(keylessTotal)).toBeGreaterThan(SEED_EXPECTED.keyless24h)
  })

  test("a 24-hour figure a search reproduces opens 감사 on exactly its window", async ({
    page,
    lane,
  }) => {
    const overview = await openOverview(page, lane.keyedUrl)
    const window = overview.audit_window
    // One closed window of whole seconds, ending where PostgreSQL counted.
    expect(window.until).toBe(overview.audit_counted_at)
    expect(Date.parse(window.until) - Date.parse(window.since)).toBe(
      OVERVIEW_WINDOW_HOURS * MS_PER_HOUR
    )
    expect(Date.parse(window.since) % MS_PER_SECOND).toBe(0)

    // Three links, each the served window unchanged and its row's action; the figure stays
    // the bare number and the link's name says which row and how many.
    for (const { row, label, kpi, action } of LINKED) {
      const link = page.locator(`tr[data-ledger="${row}"]`).getByRole("link")
      await expect(link).toHaveCount(1)
      const figure = link.locator(`[data-kpi="${kpi}"]`)
      await expect(figure).toHaveText(/^\d+$/)
      // The sr-only text is positioned, so the name puts a space after the figure.
      await expect(link).toHaveAccessibleName(
        `${await figure.textContent()} 건, ${label} 최근 ${OVERVIEW_WINDOW_HOURS}시간 — 감사에서 보기`
      )
      const href = (await link.getAttribute("href")) ?? ""
      expect(href.startsWith("#/audit?"), href).toBe(true)
      expect(
        Object.fromEntries(new URLSearchParams(href.split("?")[1]))
      ).toEqual({ since: window.since, until: window.until, action })
    }
    // The other rows have no condition a search has: no link.
    const linked = LINKED.map(({ row }) => row)
    for (const row of LEDGER_ORDER.filter((id) => !linked.includes(id))) {
      await expect(page.locator(`tr[data-ledger="${row}"] a`), row).toHaveCount(
        0
      )
    }
    await expect(page.getByTestId("ledger-link-caption")).toHaveText(
      `최근 ${OVERVIEW_WINDOW_HOURS}시간 링크는 같은 창(집계 시각 기준 ${OVERVIEW_WINDOW_HOURS}시간)으로 감사를 엽니다. ` +
        "sink 가 나중에 복제한 행이 더해질 수 있습니다. 링크가 없는 행은 감사 검색에 같은 조건이 없습니다."
    )

    // 권한 거부: the search and its histogram both send that window and action, as given.
    const denied = page.locator('tr[data-ledger="denied"]').getByRole("link")
    const figure = await denied.locator('[data-kpi="denied-24h"]').textContent()
    const linkHash = (await denied.getAttribute("href")) ?? ""
    // The ledger's sparklines (a buckets read too) are in before anything is watched.
    await expect(page.getByTestId("series-denied")).toBeVisible()
    const searched = page.waitForRequest(isSearch)
    const counted = page.waitForRequest(isBuckets)
    await denied.click()
    for (const request of [await searched, await counted]) {
      expect(sent(request)).toEqual({
        since: window.since,
        until: window.until,
        action: "permission_denied",
      })
    }
    expect(await hash(page)).toBe(linkHash)
    // It opens as 직접 지정 on that window's KST wall clocks, with the action as a chip.
    const custom = page
      .getByRole("group", { name: "기간" })
      .getByRole("button", { name: "직접 지정", exact: true })
    await expect(custom).toHaveAttribute("aria-pressed", "true")
    for (const [label, bound] of [
      ["since", window.since],
      ["until", window.until],
    ]) {
      // To the second; the browser leaves out ":00" (KST is a whole hour from UTC, so the
      // seconds are UTC's).
      const seconds = String(new Date(bound).getUTCSeconds()).padStart(2, "0")
      await expect(page.getByLabel(label)).toHaveValue(
        new RegExp(`^${kstInputValue(Date.parse(bound))}(:${seconds})?$`)
      )
    }
    const applied = page.getByTestId("audit-applied")
    await expect(applied).toHaveAttribute("data-since", window.since)
    await expect(applied).toHaveAttribute("data-until", window.until)
    await expect(applied).toContainText("action = permission_denied")
    // The same rows: the ledger's figure, PostgreSQL's count over those bounds (nothing
    // projects the stream during the lane), the histogram's total and the table.
    const [inWindow] = pgRows(
      "select count(*) from vault_audit.audit_events where event_type = 'permission_denied' " +
        `and occurred_at >= '${window.since}' and occurred_at < '${window.until}'`
    )
    expect(Number(inWindow)).toBeGreaterThan(0)
    expect(figure).toBe(inWindow)
    await expect(page.getByTestId("histogram-total")).toHaveText(
      `합계 ${inWindow}건 · 성공 0건 · 실패 ${inWindow}건`
    )
    await expect(page.getByTestId("audit-row-count")).toHaveText(inWindow)

    // 새로고침 resolves 직접 지정 again: the same two instants.
    const again = page.waitForRequest(isSearch)
    const recounted = page.waitForRequest(isBuckets)
    await page.getByRole("button", { name: "새로고침" }).click()
    for (const request of [await again, await recounted]) {
      const resent = sent(request)
      expect(Date.parse(resent.since)).toBe(Date.parse(window.since))
      expect(Date.parse(resent.until)).toBe(Date.parse(window.until))
      expect(resent.action).toBe("permission_denied")
    }

    // Another window re-searches in place: same action, and the hash is left as it is.
    const weekly = page.waitForRequest(isSearch)
    await page
      .getByRole("group", { name: "기간" })
      .getByRole("button", { name: "7일", exact: true })
      .click()
    const week = sent(await weekly)
    const preset = presetOf("7d")
    expect([preset.seconds, preset.seconds + preset.stepSeconds]).toContain(
      (Date.parse(week.until) - Date.parse(week.since)) / MS_PER_SECOND
    )
    expect(week.action).toBe("permission_denied")
    await expect(applied).toContainText("7일")
    expect(await hash(page)).toBe(linkHash)

    // A reload returns to the linked window; the 감사 menu opens the default one.
    const reopened = page.waitForRequest(isSearch)
    await page.reload()
    expect(sent(await reopened)).toEqual({
      since: window.since,
      until: window.until,
      action: "permission_denied",
    })
    const plain = page.waitForRequest(isSearch)
    await page.getByRole("link", { name: "감사", exact: true }).click()
    expect(sent(await plain).action).toBeNull()
    expect(await hash(page)).toBe("#/audit")
    await expect(
      page.getByRole("button", {
        name: presetOf(AUDIT_DEFAULT_PRESET).label,
        exact: true,
      })
    ).toHaveAttribute("aria-pressed", "true")
  })

  test("highlights writes to the app's own secrets", async ({
    page,
    lane,
    stream,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    const own = page.getByTestId("own-secret-writes")
    await expect(own.locator('[data-kpi="own-secret-writes"]')).toHaveText(
      String(SEED_EXPECTED.ownSecretWrites)
    )
    await expect(own.locator('tr[data-own-secret="true"]')).toHaveCount(
      SEED_EXPECTED.ownSecretWrites
    )
    await expect(own).toContainText(SEED_PATHS.own)
    // The inventory's own-secret figure is counted from Redis, independent of those rows.
    const ownInRedis = (await stream.paths()).filter(
      (path) => path.split("/")[1] === OWN_SERVICE_SEGMENT
    )
    expect(ownInRedis.length).toBeGreaterThanOrEqual(1)
    await expect(page.locator('[data-kpi="own-secrets"]')).toHaveText(
      String(ownInRedis.length)
    )
  })
})
