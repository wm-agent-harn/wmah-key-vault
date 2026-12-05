import {
  ADMIN_PROVENANCE,
  OVERVIEW_WINDOW_HOURS,
  OWN_SERVICE_SEGMENT,
} from "../src/lib/constants.ts"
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
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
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
    // The all-time and windowed figures are PostgreSQL's own counts.
    const [keylessTotal, denied24h] = pgRows(
      "select count(*) filter (where can_decrypt is false " +
        `and provenance is distinct from '${ADMIN_PROVENANCE}'), ` +
        "count(*) filter (where event_type = 'permission_denied' " +
        `and occurred_at >= now() - interval '${OVERVIEW_WINDOW_HOURS} hours') ` +
        "from vault_audit.audit_events"
    )[0].split("|")
    await expect(page.locator('[data-kpi="keyless-total"]')).toHaveText(
      keylessTotal
    )
    await expect(page.locator('[data-kpi="denied-24h"]')).toHaveText(denied24h)
    expect(Number(keylessTotal)).toBeGreaterThan(SEED_EXPECTED.keyless24h)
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
