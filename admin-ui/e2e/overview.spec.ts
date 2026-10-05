import { OWN_SERVICE_SEGMENT } from "../src/lib/constants.ts"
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
