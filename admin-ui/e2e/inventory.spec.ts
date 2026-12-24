import type { Page, Response } from "@playwright/test"

import {
  ACTIVITY_PLOT_HEIGHT,
  ADMIN_PROVENANCE,
  AUDIT_PATH_SERIES_PATH,
  OWN_SERVICE_SEGMENT,
} from "../src/lib/constants.ts"
import {
  apiSignIn,
  apiWrite,
  expandAllGroups,
  expandGroupOf,
  expect,
  expectAdminEvent,
  groupKeyOf,
  pathIn,
  pgExec,
  pgRows,
  settle,
  signIn,
  test,
  uniqueGroup,
  uniquePath,
  uniqueValue,
  type Traffic,
} from "./fixtures.ts"
import { AUDIT_STATEMENT_TIMEOUT_MS, OPERATORS } from "./lane.ts"

const active = uniquePath("wmah-inventory", "ACTIVE")
const inactive = uniquePath("wmah-inventory", "NO_ACTIVE")
const own = uniquePath(OWN_SERVICE_SEGMENT, "WMAH_VAULT_ADMIN_DATABASE_URL")
// The version the write of `active` made active, as the vault names it: the secret's page
// shows it, the inventory's row does not (#126).
let activeVersion = ""

// The 7일 활동 status a path never read in the window carries.
const UNREAD = "7일 읽힘 없음"
// The lane's backends cancel an audit statement after AUDIT_STATEMENT_TIMEOUT_MS; a series
// read held by the lock is refused once it has run that long, so twice that bounds the wait
// for the refusal.
const HELD_SERIES_REFUSED_WITHIN_MS = 2 * AUDIT_STATEMENT_TIMEOUT_MS

function isPathSeries(response: Response): boolean {
  return new URL(response.url()).pathname === AUDIT_PATH_SERIES_PATH
}

/** How many path-series reads the browser sent since `since`. */
function pathSeriesReads(traffic: Traffic, since: number): number {
  return traffic
    .apiRequests(since)
    .filter(
      (request) => new URL(request.url).pathname === AUDIT_PATH_SERIES_PATH
    ).length
}

type ActivityShown = {
  totals: string | null
  level: string | null
  max: string | null
  buckets: string | null
  // The buckets drawn, and each bar's height in the drawing's units (CSS px at 1×).
  reads: { bucket: number; height: number }[]
  changes: number[]
  // The 7일 활동 cell's own statuses, and any 「7일 읽힘 없음」 elsewhere in the row.
  cellStatuses: string[]
  unreadElsewhere: number
}

/** The 7일 활동 cell of every group and path row, keyed by its group key or path. */
async function activityOf(page: Page): Promise<Record<string, ActivityShown>> {
  return await page.evaluate((unread) => {
    const heads = [...document.querySelectorAll("thead th")].map(
      (head) => head.textContent?.trim() ?? ""
    )
    const column = heads.findIndex((head) => head.endsWith("활동"))
    const rows = [
      ...document.querySelectorAll<HTMLTableRowElement>(
        "tr[data-group], tr[data-path]"
      ),
    ]
    return Object.fromEntries(
      rows.map((row) => {
        const cell = row.children[column]
        const spark = cell.querySelector("[data-testid=activity-spark]")
        const marks = (kind: string) =>
          [...cell.querySelectorAll(`[data-mark="${kind}"]`)].map((mark) => ({
            bucket: Number(mark.getAttribute("data-bucket")),
            height: Number(mark.getAttribute("height")),
          }))
        const statuses = [...row.querySelectorAll("[data-status]")]
        return [
          row.dataset.group ?? row.dataset.path ?? "",
          {
            totals:
              cell
                .querySelector("[data-testid=activity-totals]")
                ?.textContent?.trim() ??
              cell.textContent?.trim() ??
              null,
            level: spark?.getAttribute("data-level") ?? null,
            max: spark?.getAttribute("data-max") ?? null,
            buckets: spark?.getAttribute("data-buckets") ?? null,
            reads: marks("read"),
            changes: marks("change").map((mark) => mark.bucket),
            cellStatuses: statuses
              .filter((status) => cell.contains(status))
              .map(
                (status) =>
                  `${status.getAttribute("data-status")} ${status.textContent?.trim()}`
              ),
            unreadElsewhere: statuses.filter(
              (status) =>
                !cell.contains(status) && status.textContent?.trim() === unread
            ).length,
          },
        ]
      })
    )
  }, UNREAD)
}

test.describe("inventory", () => {
  test.beforeAll(async ({ lane }) => {
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    activeVersion = (await apiWrite(bob, active, uniqueValue("active"), true))
      .version
    await apiWrite(bob, inactive, uniqueValue("inactive"), false)
    await apiWrite(bob, own, uniqueValue("own"), true)
    await bob.context.dispose()
  })

  test("lists every Redis path with its status, each read recorded as the operator", async ({
    page,
    lane,
    stream,
  }) => {
    const mark = await stream.mark()
    await signIn(page, lane.keyedUrl, "alice", "#/inventory")
    const paths = await stream.paths()
    await expect(page.getByTestId("inventory-count")).toHaveText(
      String(paths.length)
    )

    for (const path of [active, inactive, own]) await expandGroupOf(page, path)
    // 활성 alone: the version's ID, 25 characters, is left to the secret's page (#126).
    const activeRow = page.locator(`tr[data-path="${active}"]`)
    await expect(activeRow.locator('[data-status="active"]')).toHaveText("활성")
    expect(activeVersion).toMatch(/^rv_\d{8}T\d{12}Z$/)
    await expect(activeRow).not.toContainText(activeVersion)
    await expect(page.locator(`tr[data-path="${inactive}"]`)).toContainText(
      "활성 버전 없음"
    )
    const ownRow = page.locator(`tr[data-path="${own}"]`)
    await expect(ownRow).toHaveAttribute("data-own-secret", "true")
    await expect(ownRow).toContainText("재시작 후 적용")

    await settle(page)
    const events = await stream.since(mark)
    expect(
      events.filter((event) => event.fields.operation === "list")
    ).toHaveLength(1)
    expect(
      events
        .filter((event) => event.fields.operation === "inspect")
        .map((event) => event.fields.secret_path)
        .sort()
    ).toEqual([...paths].sort())
    for (const event of events) expectAdminEvent(event, "alice")

    // The path's own page names its active version in full, under the path.
    await activeRow.getByRole("link", { name: active }).click()
    await expect(page.getByRole("heading", { name: active })).toBeVisible()
    await expect(page.locator('h1 + p [data-status="active"]')).toHaveText(
      `활성 ${activeVersion}`
    )
  })

  for (const shortcut of ["Control+K", "Meta+K"]) {
    test(`${shortcut} finds a path and opens it, by keyboard alone, without a second read`, async ({
      page,
      lane,
      stream,
    }) => {
      await signIn(page, lane.keyedUrl, "alice", "#/inventory")
      // The path's group row: the palette finds a path whatever is open.
      await expect(
        page.locator(`tr[data-group="${groupKeyOf(active)}"]`)
      ).toBeVisible()
      await settle(page)
      const mark = await stream.mark()

      await page.keyboard.press(shortcut)
      const palette = page.getByRole("dialog", { name: "경로 검색" })
      await expect(palette).toBeVisible()
      const search = palette.getByRole("combobox", { name: "시크릿 경로 검색" })
      await expect(search).toBeFocused()
      await page.keyboard.type(active)
      await expect(palette.getByRole("option", { name: active })).toBeVisible()
      await page.keyboard.press("Enter")

      await expect(palette).toBeHidden()
      await expect(page).toHaveURL(
        new RegExp(
          `#/secrets/${active.split("/").map(encodeURIComponent).join("/")}$`
        )
      )
      await expect(page.getByRole("heading", { name: active })).toBeVisible()
      await settle(page)
      // The palette reused the cached inventory; the only read is the detail page's inspect.
      const events = await stream.since(mark)
      expect(
        events.map((event) => [
          event.fields.operation,
          event.fields.secret_path,
        ])
      ).toEqual([["inspect", active]])
    })
  }

  test("groups every path under its env/service, each group collapsed at first, its rows drawn from its first open", async ({
    page,
    lane,
    stream,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/inventory")
    const paths = await stream.paths()
    await expect(page.getByTestId("inventory-count")).toHaveText(
      String(paths.length)
    )
    const key = groupKeyOf(active)
    const toggle = page.locator(`tr[data-group="${key}"] button[aria-expanded]`)
    /** Every group row, what its toggle says and names, and the path rows drawn. */
    const groupsShown = () =>
      page.evaluate(() => {
        const rows = [
          ...document.querySelectorAll<HTMLTableRowElement>("tr[data-path]"),
        ]
        return {
          groups: [
            ...document.querySelectorAll<HTMLTableRowElement>("tr[data-group]"),
          ].map((group) => {
            const toggle = group.querySelector("button[aria-expanded]")
            const named = toggle?.getAttribute("aria-controls") ?? null
            return {
              key: group.dataset.group ?? "",
              expanded: toggle?.getAttribute("aria-expanded") ?? null,
              // What aria-controls names, resolved (null for an id with no element);
              // null without the attribute.
              controls:
                named === null
                  ? null
                  : named
                      .split(" ")
                      .filter((id) => id !== "")
                      .map(
                        (id) =>
                          document.getElementById(id)?.dataset.path ?? null
                      ),
              rows: rows
                .filter((row) => row.dataset.groupOf === group.dataset.group)
                .map((row) => row.dataset.path ?? ""),
            }
          }),
          paths: rows.map((row) => row.dataset.path ?? ""),
        }
      })

    // Before any group is opened, no path row is drawn and no toggle names a row.
    const first = await groupsShown()
    expect(first.groups.map((group) => group.key).sort()).toEqual(
      [...new Set(paths.map(groupKeyOf))].sort()
    )
    expect(first.paths).toEqual([])
    for (const group of first.groups) {
      expect(group.expanded, group.key).toBe("false")
      expect(group.controls, group.key).toBeNull()
    }

    // Its first open draws the group's rows, which its toggle then names; no other
    // group's.
    await expandGroupOf(page, active)
    const opened = await groupsShown()
    for (const group of opened.groups) {
      if (group.key === key) {
        expect(group.expanded).toBe("true")
        expect(group.rows).toContain(active)
        for (const path of group.rows) expect(groupKeyOf(path)).toBe(key)
        expect(group.controls).toEqual(group.rows)
      } else {
        expect(group.rows, group.key).toEqual([])
        expect(group.controls, group.key).toBeNull()
      }
    }

    // Opening a group shows every cell its rows had before groups.
    const row = page.locator(`tr[data-path="${active}"]`)
    await expect(row.getByRole("link", { name: active })).toBeVisible()
    const cells = row.locator("td")
    await expect(cells).toHaveCount(await page.locator("thead th").count())
    for (const cell of await cells.all()) await expect(cell).toBeVisible()
    await expect(row).toContainText("활성")
    // Activated today: the age bar is drawn empty, beside its day count.
    await expect(row.getByTestId("rotation-age-bar")).toBeAttached()
    await expect(row).toContainText("0일")

    // Closed by its toggle, its rows stay drawn and named, collapsed: not on screen, no
    // height, no focus.
    await toggle.click()
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    const groupRows = page.locator(`tr[data-group-of="${key}"]`)
    await expect
      .poll(() =>
        groupRows.evaluateAll(
          (rows) =>
            rows
              .flatMap((row) => row.getAnimations({ subtree: true }))
              .filter((animation) => animation.playState === "running").length
        )
      )
      .toBe(0)
    const closed = await groupsShown()
    const closedGroup = closed.groups.find((group) => group.key === key)
    expect(closedGroup?.rows).toEqual(
      opened.groups.find((group) => group.key === key)?.rows
    )
    expect(closedGroup?.controls).toEqual(closedGroup?.rows)
    const onScreen = await groupRows.evaluateAll((rows) => ({
      visibility: [
        ...new Set(rows.map((row) => getComputedStyle(row).visibility)),
      ],
      height: rows.reduce(
        (sum, row) => sum + row.getBoundingClientRect().height,
        0
      ),
      // A closed row's link takes no focus.
      focusable: rows.filter((row) => {
        const link = row.querySelector("a")
        link?.focus()
        return link !== null && document.activeElement === link
      }).length,
    }))
    expect(onScreen.visibility).toEqual(["collapse"])
    expect(onScreen.height).toBeLessThan(1)
    expect(onScreen.focusable).toBe(0)

    // 모두 펼치기: every path in the DOM under its group's row, each toggle naming its
    // group's rows.
    await expandAllGroups(page)
    const all = await groupsShown()
    expect([...all.paths].sort()).toEqual([...paths].sort())
    for (const group of all.groups) {
      expect(group.expanded, group.key).toBe("true")
      expect(group.rows.length, group.key).toBeGreaterThan(0)
      for (const path of group.rows) expect(groupKeyOf(path)).toBe(group.key)
      expect(group.controls, group.key).toEqual(group.rows)
    }

    // 모두 접기 drops every drawn row, and no toggle names one again.
    await page.getByRole("button", { name: "모두 접기" }).click()
    await expect(
      page.locator('tr[data-group][data-expanded="true"]')
    ).toHaveCount(0)
    const none = await groupsShown()
    expect(none.paths).toEqual([])
    for (const group of none.groups)
      expect(group.controls, group.key).toBeNull()
  })

  test("an opened group stays open through the session, and the next sign-in starts collapsed", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/inventory")
    await expect(page.getByTestId("inventory-count")).toBeVisible()
    const storage = () =>
      page.evaluate(() => ({
        local: Object.keys(localStorage).sort(),
        session: Object.keys(sessionStorage).sort(),
      }))
    const before = await storage()
    const toggle = page.locator(
      `tr[data-group="${groupKeyOf(active)}"] button[aria-expanded]`
    )
    const row = page.locator(`tr[data-path="${active}"]`)
    const open = page.locator('tr[data-group][data-expanded="true"]')

    // Into the path and Back: the screen is remounted, the group still open.
    await expandGroupOf(page, active)
    await row.getByRole("link").click()
    await expect(page.getByRole("heading", { name: active })).toBeVisible()
    await page.goBack()
    await expect(row).toBeVisible()
    await expect(toggle).toHaveAttribute("aria-expanded", "true")

    await page.getByRole("button", { name: "모두 접기" }).click()
    await expect(open).toHaveCount(0)
    await expect(row).toBeHidden()
    await expandAllGroups(page)
    await expect(
      page.locator('tr[data-path][data-collapsed="true"]')
    ).toHaveCount(0)

    // Signing out and in again: every group collapsed.
    await page.getByRole("button", { name: "로그아웃" }).click()
    await page.getByLabel("운영자").fill("alice")
    await page.getByLabel("비밀번호").fill(OPERATORS.alice)
    await page.getByRole("button", { name: "로그인" }).click()
    await expect(page.getByTestId("inventory-count")).toBeVisible()
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await expect(open).toHaveCount(0)

    // A reload: collapsed again.
    await expandGroupOf(page, active)
    await page.reload()
    await expect(page.getByTestId("inventory-count")).toBeVisible()
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await expect(row).toBeHidden()

    // Nothing of it was kept in Web Storage.
    expect(await storage()).toEqual(before)
  })

  test("draws each path's and group's 7-day reads and changes from PostgreSQL's own rows", async ({
    page,
    lane,
  }) => {
    // Two paths in one group and one in another, all in Redis; the audit rows are written
    // to PostgreSQL here (the lane has no sink) and deleted at the end.
    const group = uniqueGroup("wmah-activity")
    const busy = pathIn(group, "BUSY")
    const quiet = pathIn(group, "QUIET")
    const idle = uniquePath("wmah-activity-idle", "IDLE")
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    for (const path of [busy, quiet, idle])
      await apiWrite(bob, path, uniqueValue("activity"), true)
    await bob.context.dispose()
    const idPrefix = `activity-${group.env}`
    // [path, event_type, operation, is_lifecycle, how many, how long ago]: four reads two
    // days ago and two four days ago on busy, beside its inspect, list, reveal and failed
    // reads (none counted); a write and an activation three days ago and a switch-off five
    // days ago (the changes); one read on quiet with busy's four.
    const rows: [string, string, string | null, boolean, number, string][] = [
      [busy, "read_access", "read", false, 4, "2 days"],
      [busy, "read_access", "read", false, 2, "4 days"],
      [busy, "read_access", "inspect", false, 1, "2 days"],
      [busy, "read_access", "list", false, 1, "2 days"],
      [busy, "read_access", "reveal", false, 1, "2 days"],
      [busy, "decrypt_failure", "read", false, 1, "2 days"],
      [busy, "permission_denied", "read", false, 1, "2 days"],
      [busy, "secret_write", null, true, 1, "3 days"],
      [busy, "secret_activate", null, true, 1, "3 days"],
      [busy, "secret_deactivate", null, true, 1, "5 days"],
      [quiet, "read_access", "read", false, 1, "2 days"],
    ]
    const values = rows.flatMap(
      ([path, event, operation, lifecycle, count, ago], row) =>
        Array.from(
          { length: count },
          (_, copy) =>
            `('${idPrefix}-${row}-${copy}', '${event}', now() - interval '${ago}', '${path}', ` +
            `${operation === null ? "null" : `'${operation}'`}, '${ADMIN_PROVENANCE}', 'bob', ` +
            `'ok', ${lifecycle}, true)`
        )
    )
    pgExec(
      "insert into vault_audit.audit_events (stream_entry_id, event_type, occurred_at, " +
        "secret_path, operation, provenance, actor, outcome, is_lifecycle, can_decrypt) " +
        `values ${values.join(", ")}`
    )
    try {
      const served = page.waitForResponse(isPathSeries)
      await signIn(page, lane.keyedUrl, "alice", "#/inventory")
      const response = await served
      expect(response.status()).toBe(200)
      const series = await response.json()
      // The whole lane is drawn on one scale per level, so every path is opened.
      await expandAllGroups(page)
      await expect(page.getByTestId("latest-replicated")).toBeVisible()
      await expect(
        page.getByRole("list", { name: "7일 활동 범례" })
      ).toBeVisible()
      const shown = await activityOf(page)

      // The bucket each of this test's rows falls in, from PostgreSQL's own timestamps and
      // the window the screen asked for. One INSERT, one now(): the rows of one age share
      // their instant, so oldest first they are 5, 4, 3 and 2 days old.
      const bucketOf = (ms: string) =>
        Math.floor(
          (Number(ms) - Date.parse(series.since)) /
            (series.bucket_seconds * 1000)
        )
      const [fiveDays, fourDays, threeDays, twoDays] = pgRows(
        "select distinct floor(extract(epoch from occurred_at) * 1000)::bigint as at " +
          "from vault_audit.audit_events " +
          `where stream_entry_id like '${idPrefix}-%' order by at`
      ).map(bucketOf)
      const changed = [fiveDays, threeDays]

      // 28 or 29 buckets, as the response cut the window, on every spark.
      expect([28, 29]).toContain(series.bucket_count)
      for (const [key, row] of Object.entries(shown))
        expect(row.buckets, key).toBe(String(series.bucket_count))

      // Only the counted rows: reads with operation read, and lifecycle events.
      expect(shown[busy].totals).toBe("읽기 6 · 변경 3")
      expect(shown[quiet].totals).toBe("읽기 1 · 변경 0")
      expect(shown[idle].totals).toBe("읽기 0 · 변경 0")
      expect(shown[busy].reads.map((bar) => bar.bucket)).toEqual([
        fourDays,
        twoDays,
      ])
      expect(shown[busy].changes).toEqual(changed)
      expect(shown[quiet].reads.map((bar) => bar.bucket)).toEqual([twoDays])
      expect(shown[quiet].changes).toEqual([])
      // The group sums its own paths.
      expect(shown[group.key].level).toBe("group")
      expect(shown[group.key].totals).toBe("읽기 7 · 변경 3")
      expect(shown[group.key].reads.map((bar) => bar.bucket)).toEqual([
        fourDays,
        twoDays,
      ])
      expect(shown[group.key].changes).toEqual(changed)

      // One scale per level. No other lane path has a counted read, so busy's four
      // are the paths' largest bucket and its group's five the groups'.
      const paths = Object.values(shown).filter((row) => row.level === "path")
      const groups = Object.values(shown).filter((row) => row.level === "group")
      expect(new Set(paths.map((row) => row.max))).toEqual(new Set(["4"]))
      expect(new Set(groups.map((row) => row.max))).toEqual(new Set(["5"]))
      const tallest = (row: ActivityShown) =>
        Math.max(...row.reads.map((bar) => bar.height))
      expect(tallest(shown[busy])).toBe(ACTIVITY_PLOT_HEIGHT)
      expect(tallest(shown[quiet]) / tallest(shown[busy])).toBe(1 / 4)

      // 「7일 읽힘 없음」, a neutral status, exactly on the paths never read in the window,
      // in their 7일 활동 cell — and the newest replicated event is on screen beside it.
      await expect(
        page.getByTestId("latest-replicated").locator("time")
      ).toHaveAttribute("datetime", series.latest_event_at)
      for (const [key, row] of Object.entries(shown)) {
        const unread = row.level === "path" && row.totals?.startsWith("읽기 0 ")
        expect(
          row.cellStatuses.filter((status) => status.endsWith(UNREAD)),
          key
        ).toEqual(unread ? [`neutral ${UNREAD}`] : [])
        expect(row.unreadElsewhere, key).toBe(0)
      }
      expect(shown[idle].cellStatuses).toContain(`neutral ${UNREAD}`)
    } finally {
      pgExec(
        `delete from vault_audit.audit_events where stream_entry_id like '${idPrefix}-%'`
      )
    }
  })

  test("a failed 7일 활동 read keeps the table, shows — and why, and only 새로고침 reads it again", async ({
    page,
    lane,
    auditLock,
    traffic,
  }) => {
    // Waiting out the backend's statement timeout is most of this test.
    test.slow()
    await signIn(page, lane.keyedUrl, "alice", "#/write")
    await auditLock.hold()
    const refused = page.waitForResponse(isPathSeries, {
      timeout: HELD_SERIES_REFUSED_WITHIN_MS,
    })
    await page.getByRole("link", { name: "인벤토리", exact: true }).click()
    // The table is Redis's: it is drawn while the series waits on the lock.
    await expect(page.getByTestId("inventory-count")).toBeVisible()
    const response = await refused
    expect(response.status()).toBe(503)
    expect((await response.json()).error).toBe("audit_query_timeout")
    const alert = page.locator('[data-error-code="audit_query_timeout"]')
    await expect(alert).toBeVisible()
    await auditLock.release()

    const expectFailedCells = async () => {
      await expandAllGroups(page)
      const shown = await activityOf(page)
      expect(Object.keys(shown).length).toBeGreaterThan(0)
      for (const [key, row] of Object.entries(shown)) {
        expect(row.totals, key).toBe("—")
        expect(row.cellStatuses, key).toEqual([])
        expect(row.unreadElsewhere, key).toBe(0)
      }
      await expect(page.getByTestId("activity-spark")).toHaveCount(0)
      await expect(page.getByText(UNREAD)).toHaveCount(0)
      await expect(page.getByTestId("latest-replicated")).toHaveCount(0)
    }
    await expectFailedCells()

    // Away and back: the failed read is not made again (retryOnMount), even with the table
    // free now.
    let since = Date.now()
    await page.getByRole("link", { name: "새 시크릿", exact: true }).click()
    await expect(
      page.getByRole("heading", { name: "새 시크릿 쓰기" })
    ).toBeVisible()
    await page.getByRole("link", { name: "인벤토리", exact: true }).click()
    await expect(page.getByTestId("inventory-count")).toBeVisible()
    await settle(page)
    expect(pathSeriesReads(traffic, since), "re-entry").toBe(0)
    await expect(alert).toBeVisible()
    await expectFailedCells()

    // 새로고침 reads it again, and draws it.
    since = Date.now()
    const read = page.waitForResponse(isPathSeries)
    await page.getByRole("button", { name: "새로고침" }).click()
    expect((await read).status()).toBe(200)
    await expect(page.getByTestId("latest-replicated")).toBeVisible()
    await expect(alert).toHaveCount(0)
    await expect(page.getByTestId("activity-spark").first()).toBeVisible()
    await settle(page)
    expect(pathSeriesReads(traffic, since), "새로고침").toBe(1)
  })

  test("Escape closes the palette and returns focus", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/inventory")
    const opener = page.getByRole("button", { name: /경로 검색/ })
    await opener.focus()
    await page.keyboard.press("Enter")
    const palette = page.getByRole("dialog", { name: "경로 검색" })
    await expect(palette).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(palette).toBeHidden()
    await expect(opener).toBeFocused()
  })
})
