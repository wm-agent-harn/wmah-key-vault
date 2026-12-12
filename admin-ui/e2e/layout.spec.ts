import type { Locator, Page } from "@playwright/test"

import { DISPLAY_TIME_ZONE_LABEL } from "../src/lib/constants.ts"
import {
  apiSignIn,
  apiWrite,
  expect,
  signIn,
  test,
  uniquePath,
  uniqueValue,
} from "./fixtures.ts"
import { browserTimeZone, kstClock, kstTimestamp, NON_KST_ZONE } from "./kst.ts"

// The #104 visual system, measured in the browser: the fonts actually rendered, no screen
// wider than the window, the banner landmark, and the layout fixes of the #104 review.

// Desktop, the sidebar's breakpoint side of a tablet, and a phone.
const WIDTHS = [1280, 720, 400] as const
const HEIGHT = 800
// Shorter than the sidebar's content (328 px at 1280 wide), so the column must scroll.
const SHORT_VIEWPORT = { width: 1280, height: 300 }
// Tailwind gap-2: the space between the last-read stamp and 새로고침.
const MIN_GAP_PX = 8
// Common rule 9 and the A direction's density line: a table row is 40 px, an audit row
// (the compact density) 32 px.
const ROW_PX = { default: 40, compact: 32 } as const
// Common rule 9's square corners have one exception: the 「바로 활성화」 switch stays round,
// as IBM Carbon's toggle is (user decision, 2026-12-08). Base UI draws it as
// <span role="switch">, so the rule's selector names that role to measure it at all.
const RADIUS_EXCEPTIONS = ["[data-slot=switch]"] as const
// Rule 9's one row exception (user decision, 2026-12-08): one text-xs line under one text-sm
// line; a third line or more padding exceeds it. Measured at 1280 on 2026-12-08: each
// two-line cell's own height (padding + content) 48 px, every version row 48.5–49 px and
// the active inventory row 48.5 px. Every version row is bounded, the inactive ones too:
// their switch reads 롤백 or 활성화 without the version (user decision, 2026-12-08), since
// 「<버전>로 롤백」 and 평문 보기 did not fit one line and wrapped the row to 76.5 px.
const STACKED_ROW_MAX_PX = 49
// The columns whose cells stack a second, text-xs line: key_id under the version, who
// activated under when (the versions table and the inventory).
const STACKED_COLUMNS = [
  "버전",
  `활성화 (${DISPLAY_TIME_ZONE_LABEL})`,
  `활성화 시각 (${DISPLAY_TIME_ZONE_LABEL})`,
]

// #26a: the inventory alone lifts the main column's cap, to Tailwind's --breakpoint-2xl
// (96rem); every other screen keeps max-w-6xl (--container-6xl, 72rem) —
// node_modules/tailwindcss/theme.css:331 and :344, at the 16 px root font size.
const MAIN_MAX_WIDTH_PX = { wide: 1536, default: 1152 } as const
// Wider than the wide cap plus the 224 px menu column (md:w-56), so the window hides
// neither cap.
const WIDE_WINDOW = { width: 1920, height: 1080 }

const path = uniquePath("wmah-layout")

const SCREENS = [
  { name: "overview", hash: "#/overview", ready: '[data-kpi="secrets"]' },
  {
    name: "inventory",
    hash: "#/inventory",
    ready: '[data-testid="inventory-count"]',
  },
  {
    name: "secret detail",
    hash: `#/secrets/${path}`,
    ready: "tr[data-version]",
  },
  { name: "write", hash: "#/write", ready: "#write-value" },
  { name: "audit", hash: "#/audit", ready: '[data-testid="audit-row-count"]' },
] as const

/** Moves between screens in place: the session-long list cache is kept. */
async function goTo(page: Page, hash: string) {
  await page.evaluate((next) => {
    window.location.hash = next
  }, hash)
}

type RenderedFont = {
  familyName: string
  postScriptName: string
  isCustomFont: boolean
  glyphCount: number
}

/** The font that drew most of a node's text, as Chromium reports it. */
async function dominantFont(page: Page, selector: string) {
  const cdp = await page.context().newCDPSession(page)
  try {
    await cdp.send("DOM.enable")
    await cdp.send("CSS.enable")
    const { root } = await cdp.send("DOM.getDocument")
    const { nodeId } = await cdp.send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector,
    })
    const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId })
    return fonts.reduce<RenderedFont | null>(
      (most, font) =>
        most === null || font.glyphCount > most.glyphCount ? font : most,
      null
    )
  } finally {
    await cdp.detach()
  }
}

function isFont(
  font: RenderedFont | null,
  familyName: string,
  postScriptName: string
): boolean {
  return (
    font !== null &&
    font.isCustomFont &&
    (font.familyName.startsWith(familyName) ||
      font.postScriptName.startsWith(postScriptName))
  )
}

/** Distance between two boxes; negative when they overlap on both axes. */
async function gapBetween(a: Locator, b: Locator): Promise<number> {
  const first = await a.boundingBox()
  const second = await b.boundingBox()
  if (first === null || second === null) throw new Error("not laid out")
  return Math.max(
    second.x - (first.x + first.width),
    first.x - (second.x + second.width),
    second.y - (first.y + first.height),
    first.y - (second.y + second.height)
  )
}

test.describe("layout", () => {
  test.beforeAll(async ({ lane }) => {
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    await apiWrite(bob, path, uniqueValue("layout-old"), false)
    await apiWrite(bob, path, uniqueValue("layout-new"), true)
    // A newer version left inactive: its row carries the 활성화 switch, the old one 롤백.
    await apiWrite(bob, path, uniqueValue("layout-pending"), false)
    await bob.context.dispose()
  })

  test("Hangul text is IBM Plex Sans KR and the key prefix IBM Plex Mono", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    await expect(page.getByRole("heading", { name: "개요" })).toBeVisible()
    // Fonts load as a screen needs their unicode ranges; the check is on what was drawn.
    await expect
      .poll(async () =>
        isFont(
          await dominantFont(page, "main h1"),
          "IBM Plex Sans KR",
          "IBMPlexSansKR"
        )
      )
      .toBe(true)
    await expect
      .poll(async () =>
        isFont(
          await dominantFont(page, '[data-testid="key-prefix"] > span'),
          "IBM Plex Mono",
          "IBMPlexMono"
        )
      )
      .toBe(true)
  })

  test("no screen is wider than the window", async ({ page, lane }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: HEIGHT })
      for (const screen of SCREENS) {
        await goTo(page, screen.hash)
        await expect(page.locator(screen.ready).first()).toBeVisible()
        // Every screen that shows read data says when it was read.
        if (screen.name !== "write") {
          await expect(page.getByTestId("last-read").first()).toBeVisible()
        }
        const { scrollWidth, innerWidth } = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        }))
        expect(scrollWidth, `${screen.name} at ${width}px`).toBeLessThanOrEqual(
          innerWidth
        )
      }
    }
  })

  test("only the inventory widens the main column (#26a)", async ({
    page,
    lane,
  }) => {
    await page.setViewportSize(WIDE_WINDOW)
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    const main = page.getByRole("main")
    for (const screen of SCREENS) {
      await goTo(page, screen.hash)
      await expect(page.locator(screen.ready).first()).toBeVisible()
      const expected =
        screen.name === "inventory"
          ? MAIN_MAX_WIDTH_PX.wide
          : MAIN_MAX_WIDTH_PX.default
      const box = await main.evaluate((element) => ({
        maxWidth: getComputedStyle(element).maxWidth,
        width: element.getBoundingClientRect().width,
      }))
      expect(box.maxWidth, screen.name).toBe(`${expected}px`)
      // The cap, not the window, sets the column's width.
      expect(box.width, screen.name).toBe(expected)
    }
  })

  test("the versions table fits a desktop window without scrolling sideways", async ({
    page,
    lane,
  }) => {
    // The widest rows it has: versions named rv_<UTC time>, 직전 활성, a rollback and an
    // activation switch.
    const versions = uniquePath("wmah-layout", "VERSIONS")
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    await apiWrite(bob, versions, uniqueValue("first"), true)
    await apiWrite(bob, versions, uniqueValue("second"), true)
    await apiWrite(bob, versions, uniqueValue("third"), false)
    await bob.context.dispose()

    const [desktop, , phone] = WIDTHS
    await page.setViewportSize({ width: desktop, height: HEIGHT })
    await signIn(page, lane.keyedUrl, "alice", `#/secrets/${versions}`)
    const previous = page.locator('tr[data-version-state="previous"]')
    await expect(
      previous.getByRole("button", { name: "로 롤백" })
    ).toBeVisible()
    const table = page.getByRole("region", { name: "버전 표" })
    const overflow = () =>
      table.evaluate((element) => element.scrollWidth - element.clientWidth)
    expect(await overflow(), `at ${desktop}px`).toBeLessThanOrEqual(0)
    // An open reveal row does not widen it.
    await previous.getByRole("button", { name: "평문 보기" }).click()
    await expect(page.locator("tr[data-reveal-row]")).toBeVisible()
    expect(await overflow(), "with a reveal row open").toBeLessThanOrEqual(0)

    // Precondition that makes the check able to fail: in a phone-wide window the same
    // table does scroll, inside its own region.
    await page.setViewportSize({ width: phone, height: HEIGHT })
    await expect.poll(overflow).toBeGreaterThan(0)
  })

  test("the inventory table keeps its age column on a desktop window", async ({
    page,
    lane,
  }) => {
    // Far longer than any production path (prod/wmah-llm-auth-gateway/LAG_PROVIDER_API_KEY)
    // and than every other spec's path, so this row decides the table's width whatever
    // ran before: unbroken, it cannot fit at 1280 px; broken after its slashes, it does.
    const long = uniquePath(
      "wmah-llm-auth-gateway-nightly-rotation",
      "LAG_PROVIDER_API_KEY_SECONDARY_REGION"
    )
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    await apiWrite(bob, long, uniqueValue("long"), true)
    await bob.context.dispose()

    const [desktop, , phone] = WIDTHS
    await page.setViewportSize({ width: desktop, height: HEIGHT })
    await signIn(page, lane.keyedUrl, "alice", "#/inventory")
    await expect(page.locator(`tr[data-path="${long}"]`)).toBeVisible()
    const table = page.getByRole("region", { name: "인벤토리 표" })
    const overflow = () =>
      table.evaluate((element) => element.scrollWidth - element.clientWidth)
    expect(await overflow(), `at ${desktop}px`).toBeLessThanOrEqual(0)

    // Precondition that makes the check able to fail: a phone-wide window scrolls it.
    await page.setViewportSize({ width: phone, height: HEIGHT })
    await expect.poll(overflow).toBeGreaterThan(0)
  })

  test("the main menu sits in the banner landmark", async ({ page, lane }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    await expect(
      page.getByRole("banner").getByRole("navigation", { name: "주 메뉴" })
    ).toBeVisible()
  })

  test("the recent-audit card keeps its stamp and 새로고침 apart (review #3)", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", `#/secrets/${path}`)
    const card = page
      .locator('[data-slot="card"]')
      .filter({ hasText: "이 경로의 최근 감사" })
    const stamp = card.getByTestId("last-read")
    const refresh = card.getByRole("button", { name: "새로고침" })
    await expect(stamp).toBeVisible()
    await expect(refresh).toBeVisible()
    expect(await gapBetween(stamp, refresh)).toBeGreaterThanOrEqual(MIN_GAP_PX)
  })

  test("the menu shows where 새 시크릿 and 새 버전 쓰기 are (review #13)", async ({
    page,
    lane,
  }) => {
    const style = (link: Locator) =>
      link.evaluate((element) => {
        const computed = getComputedStyle(element)
        return {
          boxShadow: computed.boxShadow,
          textDecorationLine: computed.textDecorationLine,
        }
      })
    await signIn(page, lane.keyedUrl, "alice", "#/write")
    const newSecret = page.getByRole("link", { name: "새 시크릿", exact: true })
    await expect(newSecret).toHaveAttribute("aria-current", "page")
    const current = await style(newSecret)

    await page.getByRole("link", { name: "개요", exact: true }).click()
    await expect(page.getByRole("heading", { name: "개요" })).toBeVisible()
    await expect(newSecret).not.toHaveAttribute("aria-current", "page")
    expect(current).not.toEqual(await style(newSecret))

    // A new version of a secret is written inside the inventory.
    await goTo(page, `#/write/${path}`)
    await expect(
      page.getByRole("heading", { name: "새 버전 쓰기" })
    ).toBeVisible()
    await expect(
      page
        .getByRole("navigation", { name: "주 메뉴" })
        .getByRole("link", { name: "인벤토리" })
    ).toHaveAttribute("aria-current", "page")
    await expect(newSecret).not.toHaveAttribute("aria-current", "page")
  })

  test("a short window scrolls the menu column, not the page (review #15)", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    await page.setViewportSize(SHORT_VIEWPORT)
    await goTo(page, "#/audit")
    await expect(page.getByTestId("audit-row-count")).toBeVisible()
    const header = page.getByRole("banner")
    // Preconditions that make the check able to fail: the column overflows (with or
    // without the fix), and so does the page, so the window could scroll instead.
    expect(
      await header.evaluate(
        (element) => element.scrollHeight > element.clientHeight
      )
    ).toBe(true)
    expect(
      await page.evaluate(
        () => document.documentElement.scrollHeight > window.innerHeight
      )
    ).toBe(true)
    expect(await page.evaluate(() => window.scrollY)).toBe(0)

    const signOut = page.getByRole("button", { name: "로그아웃" })
    await signOut.scrollIntoViewIfNeeded()
    await expect(signOut).toBeInViewport()
    expect(
      await header.evaluate((element) => element.scrollTop)
    ).toBeGreaterThan(0)
    expect(await page.evaluate(() => window.scrollY)).toBe(0)
  })

  test("tables keep the ledger density, no centred cell, square corners (rule 9)", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    // Desktop: STACKED_ROW_MAX_PX was measured at this width.
    expect(page.viewportSize()?.width).toBe(WIDTHS[0])
    const densities = new Set<string>()
    const stacked: { screen: string; column: string; own: number }[] = []
    const boundedRows: {
      screen: string
      switchText: string | null
      height: number
    }[] = []
    const measured: { screen: string; name: string | null; density: string }[] =
      []
    const leftAligned: string[] = []
    for (const screen of SCREENS) {
      await goTo(page, screen.hash)
      await expect(page.locator(screen.ready).first()).toBeVisible()
      if (screen.name === "audit") {
        // The histogram's bucket table is drawn only once opened.
        await page.getByRole("button", { name: "표로 보기" }).click()
        await expect(page.locator("tr[data-bucket-row]").first()).toBeVisible()
      }
      const { tables, rounded } = await page.evaluate((allowed) => {
        const height = (element: Element) =>
          element.getBoundingClientRect().height
        const excepted = (element: Element) =>
          allowed.some((selector) => element.matches(selector))
        return {
          tables: [...document.querySelectorAll("table")]
            .filter((table) => table.getClientRects().length > 0)
            .map((table) => {
              // A row's height follows its content, so a copy of the first row with one
              // character per cell measures the height the table gives a one-line row.
              const first = table.querySelector("tbody tr")
              let oneLine: number | null = null
              if (first !== null) {
                const copy = first.cloneNode(true) as HTMLTableRowElement
                for (const cell of copy.children) cell.textContent = "x"
                first.parentElement?.append(copy)
                oneLine = height(copy)
                copy.remove()
              }
              // A path or a version reads from the left (not 버전 수, a count).
              const headTexts = [...table.querySelectorAll("thead th")].map(
                (head) => head.textContent?.trim() ?? ""
              )
              const left = headTexts.flatMap((head, index) =>
                head.startsWith("경로") || head === "버전" ? [index] : []
              )
              return {
                name:
                  table
                    .closest("[data-slot=table-container]")
                    ?.getAttribute("aria-label") ?? null,
                leftHeads: left.map((index) => headTexts[index]),
                notLeft: [...table.querySelectorAll("tbody tr")].flatMap(
                  (row) =>
                    left
                      .map((index) => row.children[index])
                      .filter(
                        (cell) =>
                          cell !== undefined &&
                          !["start", "left"].includes(
                            getComputedStyle(cell).textAlign
                          )
                      )
                      .map((cell) => cell.textContent)
                ),
                density:
                  table.closest("[data-density=compact]") === null
                    ? ("default" as const)
                    : ("compact" as const),
                heads: [...table.querySelectorAll("thead tr")].map(height),
                oneLine,
                centred: [...table.querySelectorAll("th, td")]
                  .filter((cell) =>
                    getComputedStyle(cell).textAlign.includes("center")
                  )
                  .map((cell) => cell.textContent),
              }
            }),
          rounded: [
            ...document.querySelectorAll(
              "button, input, select, textarea, [role=switch], [data-slot=card], [data-slot=badge], [data-slot=alert]"
            ),
          ]
            .filter((element) => {
              const style = getComputedStyle(element)
              return [
                style.borderTopLeftRadius,
                style.borderTopRightRadius,
                style.borderBottomRightRadius,
                style.borderBottomLeftRadius,
              ].some((radius) => radius !== "0px")
            })
            .map((element) => ({
              html: element.outerHTML.slice(0, 120),
              excepted: excepted(element),
            })),
        }
      }, RADIUS_EXCEPTIONS)
      expect(
        rounded.filter((element) => !element.excepted),
        screen.name
      ).toEqual([])
      // The exception is measured: on the write screen it is the one rounded element.
      if (screen.name === "write")
        expect(
          rounded.filter((element) => element.excepted),
          screen.name
        ).toHaveLength(1)
      for (const table of tables) {
        densities.add(table.density)
        measured.push({
          screen: screen.name,
          name: table.name,
          density: table.density,
        })
        leftAligned.push(
          ...table.leftHeads.map((head) => `${screen.name} ${head}`)
        )
        const rowPx = ROW_PX[table.density]
        expect(table.centred, screen.name).toEqual([])
        expect(table.notLeft, `${screen.name} 경로·버전 cells`).toEqual([])
        expect(table.heads.length, screen.name).toBeGreaterThan(0)
        for (const head of table.heads) {
          expect(head, `${screen.name} header row`).toBeCloseTo(rowPx, 1)
        }
        if (table.oneLine !== null) {
          expect(table.oneLine, `${screen.name} row`).toBeCloseTo(rowPx, 1)
        }
      }
      // The versions (a reveal row is a tr[data-reveal-row]) and this test's active secret.
      const rows = await page.evaluate(
        ({ selector, columns }) =>
          [...document.querySelectorAll(selector)].map((row) => {
            const heads = [
              ...(row.closest("table")?.querySelectorAll("thead th") ?? []),
            ].map((head) => head.textContent?.trim() ?? "")
            return {
              // An inactive version row carries the switch: its text, or null.
              switchText:
                row
                  .querySelector(
                    "td:last-child button[aria-label$='롤백'], td:last-child button[aria-label$='활성화']"
                  )
                  ?.textContent?.trim() ?? null,
              height: row.getBoundingClientRect().height,
              // A cell's own height — its padding and its content — so a taller cell
              // elsewhere in the row (the actions, when they wrap) cannot mask it.
              cells: [...row.children]
                .map((cell, index) => ({ cell, column: heads[index] }))
                .filter(
                  ({ cell, column }) =>
                    columns.includes(column) &&
                    cell.querySelector(":scope > div") !== null
                )
                .map(({ cell, column }) => {
                  const style = getComputedStyle(cell)
                  const content = document.createRange()
                  content.selectNodeContents(cell)
                  return {
                    column,
                    own:
                      parseFloat(style.paddingTop) +
                      parseFloat(style.paddingBottom) +
                      content.getBoundingClientRect().height,
                  }
                }),
            }
          }),
        {
          selector: `tr[data-version], tr[data-path="${path}"]`,
          columns: STACKED_COLUMNS,
        }
      )
      for (const row of rows) {
        boundedRows.push({
          screen: screen.name,
          switchText: row.switchText,
          height: row.height,
        })
        for (const cell of row.cells)
          stacked.push({ screen: screen.name, ...cell })
      }
    }
    // Rule 9's one row exception, measured on every two-line cell and on every version row.
    expect(
      stacked.map((cell) => `${cell.screen} ${cell.column}`).sort()
    ).toEqual(
      [
        `inventory 활성화 시각 (${DISPLAY_TIME_ZONE_LABEL})`,
        "secret detail 버전",
        "secret detail 버전",
        "secret detail 버전",
        `secret detail 활성화 (${DISPLAY_TIME_ZONE_LABEL})`,
      ].sort()
    )
    for (const cell of stacked) {
      const name = `${cell.screen} ${cell.column}`
      expect(cell.own, name).toBeGreaterThan(ROW_PX.default)
      expect(cell.own, name).toBeLessThanOrEqual(STACKED_ROW_MAX_PX)
    }
    for (const row of boundedRows) {
      const name = `${row.screen} row ${row.switchText ?? "without a switch"}`
      expect(row.height, name).toBeLessThanOrEqual(STACKED_ROW_MAX_PX)
    }
    // This test's secret, newest first: the inactive newer version (활성화), the active one,
    // the older one it replaced (롤백); and its inventory row. Both switches were the rows'
    // widest content, so both are measured.
    expect(boundedRows.map((row) => [row.screen, row.switchText])).toEqual([
      ["inventory", null],
      ["secret detail", "활성화"],
      ["secret detail", null],
      ["secret detail", "롤백"],
    ])
    // Both densities were measured: the audit table is the compact one.
    expect([...densities].sort()).toEqual(["compact", "default"])
    // ... and so is the histogram's bucket table, opened above.
    expect(measured).toContainEqual({
      screen: "audit",
      name: "구간별 건수 표",
      density: "compact",
    })
    // The left-alignment check read the path and version columns it is about.
    expect(leftAligned).toEqual(
      expect.arrayContaining([
        "inventory 경로",
        "secret detail 버전",
        "audit 경로 / prefix",
        "audit 버전",
      ])
    )
  })
})

// Common rule 8: every time is absolute and in KST, whatever zone the browser is in. The
// browser runs in another zone here, so a browser-local time would show.
test.describe("times in KST", () => {
  test.use({ timezoneId: NON_KST_ZONE })

  test("the read stamp and the time columns show KST", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", `#/secrets/${path}`)
    expect(await browserTimeZone(page)).toBe(NON_KST_ZONE)

    const stamp = page.getByTestId("last-read").first()
    await expect(stamp).toHaveText(
      new RegExp(` \\(${DISPLAY_TIME_ZONE_LABEL}\\)$`)
    )
    const time = stamp.locator("time")
    const readAt = new Date((await time.getAttribute("datetime")) ?? "")
    // The time alone on the day of the read, with the date once that day is over.
    expect([kstClock(readAt), kstTimestamp(readAt)]).toContain(
      await time.textContent()
    )

    for (const name of ["생성", "활성화"]) {
      await expect(
        page.getByRole("columnheader", {
          name: `${name} (${DISPLAY_TIME_ZONE_LABEL})`,
          exact: true,
        })
      ).toBeVisible()
    }
    // The audit screen lists the lane's seeded rows.
    await goTo(page, "#/audit")
    await expect(
      page.getByRole("columnheader", {
        name: `시각 (${DISPLAY_TIME_ZONE_LABEL})`,
        exact: true,
      })
    ).toBeVisible()
  })
})
