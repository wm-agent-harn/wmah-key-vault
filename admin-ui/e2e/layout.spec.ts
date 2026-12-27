import type { Locator, Page } from "@playwright/test"

import {
  DISPLAY_TIME_ZONE_LABEL,
  OWN_SERVICE_SEGMENT,
  PALETTE_SEARCH_LABEL,
} from "../src/lib/constants.ts"
import {
  apiSignIn,
  apiWrite,
  expandAllGroups,
  expandGroupOf,
  expect,
  groupKeyOf,
  signIn,
  test,
  uniquePath,
  uniqueValue,
} from "./fixtures.ts"
import { browserTimeZone, kstClock, kstTimestamp, NON_KST_ZONE } from "./kst.ts"
import { expectPageFits, HEIGHT, WIDTHS } from "./viewport.ts"

// The #104 visual system, measured in the browser: the fonts actually rendered, no screen
// wider than the window, the banner landmark, and the layout fixes of the #104 review.

// Shorter than the sidebar's content (328 px at 1280 wide), so the column must scroll.
const SHORT_VIEWPORT = { width: 1280, height: 300 }
// Tailwind gap-2: the space between the last-read stamp and 새로고침.
const MIN_GAP_PX = 8
// Common rule 9 and the A direction's density line: a table row is 40 px, an audit row
// (the compact density) 32 px.
const ROW_PX = { default: 40, compact: 32 } as const
// Common rule 9's corners (theme RentalBooking Blue, user decision, 2026-12-16; every corner
// was square before): a control, a select's list and an alert have 6 px, what stands on the
// canvas and a dialog 8 px. A toast stands over the screen as a dialog does, 8 px; a row of
// a select's list or of the path search is picked as a control is, 6 px. The
// 「바로 활성화」 switch is a pill, as IBM Carbon's toggle is (user decision, 2026-12-08); Base
// UI draws it as <span role="switch">, so its selector names that slot to measure it at all.
// A chart's bar and an inventory group's name are buttons too, drawn as marks and text, and
// the path search's input has its group's corners around it.
// The first selector an element matches gives its corner; null is a pill. One that matches
// none fails.
const CORNERS: { selector: string; px: number | null }[] = [
  { selector: "[data-slot=switch]", px: null },
  {
    selector:
      "[data-slot=card], [data-slot=table-container]:not([data-slot=card] *), [data-slot=dialog-content], [data-slot=alert-dialog-content], [data-slot=toast]",
    px: 8,
  },
  {
    selector:
      "[class*='group/button'], [data-slot=input], [data-slot=textarea], [data-slot=input-group], [data-slot=select-trigger], [data-slot=select-content], [data-slot=select-item], [data-slot=command-item], [data-slot=alert]",
    px: 6,
  },
  {
    selector:
      "[data-bucket-start], tr[data-group] button, [data-slot=input-group] input",
    px: 0,
  },
]
// What is measured for its corners: every control, and every surface with a shape of its own.
const CORNERED =
  "button, input, select, textarea, [role=switch], [data-slot=card], [data-slot=table-container], [data-slot=badge], [data-slot=alert], [data-slot=input-group], [data-slot=select-content], [data-slot=select-item], [data-slot=command-item], [data-slot=dialog-content], [data-slot=alert-dialog-content], [data-slot=toast]"
// Rule 9's one row exception (user decision, 2026-12-08): one text-xs line under one text-sm
// line; a third line or more padding exceeds it. The bound is that row added up — the cell's
// py-1.5, the two line heights and the row's border — so it has no slack, on purpose (#114):
// measured at 1280 on 2026-12-16, a row is 49 px (the last, with no border of its own, 48.5),
// in another typeface too, and over the bound with 0.5 px more padding (49.5) or text 1 px
// larger (51.8). Every version row is bounded, the inactive ones too:
// their switch reads 롤백 or 활성화 without the version (user decision, 2026-12-08), since
// 「<버전>로 롤백」 and 평문 보기 did not fit one line and wrapped the row to 76.5 px.
// It bounds the inventory's layout path row as well (e9fc5fc maximum 49.0 px) and,
// a priori, every group row: one line by design, measured 42 px.
const STACKED_ROW_MAX_PX = 6 + 20 + 16 + 6 + 1
// Rule 9 for the inventory's other rows, against their e9fc5fc baselines, never
// growing. Heights are read at 0.1 px (Math.round(h × 10) / 10) and a bound is the e9fc5fc
// maximum rounded up to the next 0.5 px; the rows' reveal wrappers measured no taller on
// e9fc5fc, so no tolerance is added.
// An own-secret row, whose 상태 cell stacks 활성 and 자기 시크릿 (e9fc5fc maximum 57.0 px).
const OWN_SECRET_ROW_MAX_PX = 57
// The long path's row, whose path breaks after its slashes (e9fc5fc maximum 73.0 px).
const LONG_PATH_ROW_MAX_PX = 73
// A 1600 px window shows the whole inventory table with production-length keys —
// the inventory's main column at its wide cap less the menu. It is checked on the
// lane's own keys, before this file writes its long path. A production-shaped inventory
// shows whole from 1440 px since the rows draw no version ID (#126, measured 2026-12-23),
// but the lane's does not: its group keys, e2e-<12 characters>/<service>, run to 35
// characters against production's 26, and a group row is one line, so 경로 is about 75 px
// wider (379 against 307 at 1440 with the inventory spec's paths alone, every other column
// the same) and the table runs 51 px past the region.
const FIT_WIDTH = 1600
// The longest group key production has: prod/wmah-llm-auth-gateway, 26 characters (the dev
// host's longest, measured 2026-12-12, is prod/wmah-observability at 23). A group row is one
// line, so the table only widens as its longest key grows: a fit with a lane key at least
// this long covers every production key. So the lane's longest key must reach this bound
// (a lower bound) for the FIT_WIDTH check to prove anything about production.
const PRODUCTION_KEY_MAX_CHARS = 26
// The columns whose cells stack a second, text-xs line: key_id under the version, who
// activated under when (the versions table and the inventory).
const STACKED_COLUMNS = [
  "버전",
  `활성화 (${DISPLAY_TIME_ZONE_LABEL})`,
  `활성화 시각 (${DISPLAY_TIME_ZONE_LABEL})`,
]

// The menu's three places (the overview, the inventory and the audit screen) lift the main
// column's cap, to Tailwind's --breakpoint-2xl (96rem); a secret's pages and the write form
// keep max-w-6xl (--container-6xl, 72rem) — node_modules/tailwindcss/theme.css:331 and
// :344, at the 16 px root font size (#126, #135).
const MAIN_MAX_WIDTH_PX = { wide: 1536, default: 1152 } as const
// The screens that take the wide column.
const WIDE_SCREEN_NAMES: readonly string[] = ["overview", "inventory", "audit"]
// The menu column beside the main one from 768 px on (md:w-56).
const MENU_PX = 224
// Wider than the wide cap plus the 224 px menu column (md:w-56), so the window hides
// neither cap.
const WIDE_WINDOW = { width: 1920, height: 1080 }
// The desktop widths the inventory's columns are checked at: the table scrolls in its
// region, shows whole, and stands in a window wider than the main column's cap.
const INVENTORY_COLUMN_WIDTHS = [WIDTHS[0], FIT_WIDTH, WIDE_WINDOW.width]
// The fit test's windows: past both caps of the main column (1920) and between them (1440:
// the default column is capped there, a wide one is not), then the desktop, the tablet and
// the phone (#135).
const FIT_WIDTHS = [1920, 1440, ...WIDTHS] as const

const path = uniquePath("wmah-layout")

const SCREENS = [
  { name: "overview", hash: "#/overview", ready: '[data-kpi="secrets"]' },
  {
    name: "inventory",
    hash: "#/inventory",
    // Its 7일 활동 drawn: the table at its full width.
    ready: '[data-testid="activity-totals"]',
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

/** Every corner the page shows now, against the rule its element falls under. */
async function measureCorners(page: Page) {
  return await page.evaluate(
    ({ cornered, rules }) =>
      [...document.querySelectorAll<HTMLElement>(cornered)]
        // Base UI's switch and select keep a hidden native input for forms.
        .filter((element) => !element.matches("input[aria-hidden=true]"))
        .filter(
          (element) =>
            !element.matches("[data-slot=card] [data-slot=table-container]")
        )
        .map((element) => {
          const style = getComputedStyle(element)
          const rule = rules.find(({ selector }) => element.matches(selector))
          const half = element.getBoundingClientRect().height / 2
          return {
            slot: element.dataset.slot ?? null,
            html: element.outerHTML.slice(0, 120),
            want:
              rule === undefined
                ? "no rule"
                : rule.px === null
                  ? "pill"
                  : `${rule.px}px`,
            got: [
              style.borderTopLeftRadius,
              style.borderTopRightRadius,
              style.borderBottomRightRadius,
              style.borderBottomLeftRadius,
            ].map((radius) =>
              rule?.px === null && parseFloat(radius) >= half ? "pill" : radius
            ),
          }
        }),
    { cornered: CORNERED, rules: CORNERS }
  )
}

type Corners = Awaited<ReturnType<typeof measureCorners>>

/** The corners that are not what their rule asks for. */
function wrongCorners(corners: Corners): Corners {
  return corners.filter(({ want, got }) => got.some((px) => px !== want))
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

/** The cue a named table region draws at `edge` while columns lie past it
 * (components/ui/table.tsx). */
function scrollCue(page: Page, region: Locator, edge: "start" | "end") {
  return page
    .locator("[data-slot=table-scroll]")
    .filter({ has: region })
    .locator(`[data-slot=scroll-cues] > [data-edge=${edge}]`)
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

/** Waits until no animation of the document runs, as accessibility.ts:11-15 does: a box
 * read mid-animation (a dialog zooming in) is the animation's, not the layout's. */
async function waitForAnimations(page: Page) {
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every((animation) => animation.playState !== "running")
  )
}

/** A locator's box in the window. */
async function boxOf(locator: Locator) {
  const box = await locator.boundingBox()
  if (box === null) throw new Error("not laid out")
  return box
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

  for (const colorScheme of ["light", "dark"] as const) {
    test(`no screen is wider than the window (${colorScheme})`, async ({
      page,
      lane,
    }) => {
      await page.emulateMedia({ colorScheme })
      await signIn(page, lane.keyedUrl, "alice", "#/overview")
      await expect(page.locator("html")).toHaveClass(
        new RegExp(`\\b${colorScheme}\\b`)
      )
      for (const width of FIT_WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHT })
        for (const screen of SCREENS) {
          await goTo(page, screen.hash)
          await expect(page.locator(screen.ready).first()).toBeVisible()
          // Every screen that shows read data says when it was read.
          if (screen.name !== "write") {
            await expect(page.getByTestId("last-read").first()).toBeVisible()
          }
          await expectPageFits(
            page,
            `${screen.name} at ${width}px (${colorScheme})`
          )
        }
      }
    })
  }

  test("the menu's places widen the main column; a secret's pages and the write form keep the default", async ({
    page,
    lane,
  }) => {
    await page.setViewportSize(WIDE_WINDOW)
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    const main = page.getByRole("main")
    // Past both caps, then between them: at 1440 the default column is capped, a wide one
    // is not.
    for (const viewport of [WIDE_WINDOW, { width: 1440, height: HEIGHT }]) {
      await page.setViewportSize(viewport)
      for (const screen of SCREENS) {
        await goTo(page, screen.hash)
        await expect(page.locator(screen.ready).first()).toBeVisible()
        const cap = WIDE_SCREEN_NAMES.includes(screen.name)
          ? MAIN_MAX_WIDTH_PX.wide
          : MAIN_MAX_WIDTH_PX.default
        const scope = `${screen.name} at ${viewport.width}px`
        const box = await main.evaluate((element) => ({
          maxWidth: getComputedStyle(element).maxWidth,
          width: element.getBoundingClientRect().width,
        }))
        expect(box.maxWidth, scope).toBe(`${cap}px`)
        // The cap or, where the window is narrower, the window less the menu sets the
        // column's width.
        expect(box.width, scope).toBe(Math.min(viewport.width - MENU_PX, cap))
      }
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
      previous.getByRole("button", { name: "롤백 · " })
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

  for (const colorScheme of ["light", "dark"] as const) {
    test(`the ledger shows its 판정 column at ${WIDTHS[1]} px (${colorScheme})`, async ({
      page,
      lane,
    }) => {
      await page.setViewportSize({ width: WIDTHS[1], height: HEIGHT })
      await page.emulateMedia({ colorScheme })
      await signIn(page, lane.keyedUrl, "alice", "#/overview")
      await expect(page.getByTestId("series-keyless")).toBeVisible()
      const region = page.getByRole("region", { name: "점검 원장 표" })
      // The page scrolls down only: bringing a cell into view could scroll the region
      // sideways and show a column the window does not.
      await region.evaluate((element) => {
        const box = element.getBoundingClientRect()
        window.scrollTo(
          0,
          window.scrollY + box.top + box.height / 2 - window.innerHeight / 2
        )
      })
      expect(await region.evaluate((element) => element.scrollLeft)).toBe(0)

      const cells = await region.evaluate((element) => {
        const box = element.getBoundingClientRect()
        return [
          element.querySelector("thead th:last-child"),
          ...element.querySelectorAll("tbody tr > td:last-child"),
        ].map((cell) => {
          const own = cell!.getBoundingClientRect()
          const hit = document.elementFromPoint(
            own.left + own.width / 2,
            own.top + own.height / 2
          )
          return {
            text: cell!.textContent,
            inRegion:
              own.left >= box.left &&
              own.right <= box.right &&
              own.top >= box.top &&
              own.bottom <= box.bottom,
            inWindow:
              own.left >= 0 &&
              own.right <= window.innerWidth &&
              own.top >= 0 &&
              own.bottom <= window.innerHeight,
            hit: hit !== null && cell!.contains(hit),
          }
        })
      })
      const rows = await region.locator("tbody tr").count()
      expect(rows).toBeGreaterThan(0)
      expect(cells, "판정 and one verdict per row").toHaveLength(rows + 1)
      expect(cells[0].text).toBe("판정")
      for (const cell of cells)
        expect(cell, `${cell.text} wholly in view`).toEqual({
          text: cell.text,
          inRegion: true,
          inWindow: true,
          hit: true,
        })
    })
  }

  test("the inventory table scrolls inside its own region, never the page, and no row grows", async ({
    page,
    lane,
  }) => {
    const [desktop, , phone] = WIDTHS
    const region = page.getByRole("region", { name: "인벤토리 표" })
    const overflow = () =>
      region.evaluate((element) => element.scrollWidth - element.clientWidth)

    // Before this test writes its own paths, with every group open, the whole table shows
    // at FIT_WIDTH — with the lane's longest group key at least as long as production's, so
    // the fit covers every production key (PRODUCTION_KEY_MAX_CHARS).
    await page.setViewportSize({ width: FIT_WIDTH, height: HEIGHT })
    await signIn(page, lane.keyedUrl, "alice", "#/inventory")
    await expandAllGroups(page)
    // Measured with every 7일 활동 cell drawn.
    await expect(page.getByTestId("latest-replicated")).toBeVisible()
    const longestKey = (
      await page
        .locator("tr[data-group]")
        .evaluateAll((rows) =>
          rows.map((row) => row.getAttribute("data-group") ?? "")
        )
    ).reduce((longest, key) => (key.length > longest.length ? key : longest))
    expect(
      longestKey.length,
      `the lane's longest group key, ${longestKey} (${longestKey.length} characters)`
    ).toBeGreaterThanOrEqual(PRODUCTION_KEY_MAX_CHARS)
    expect(await overflow(), `at ${FIT_WIDTH}px`).toBeLessThanOrEqual(0)
    // With nothing past either edge, neither is shaded.
    for (const edge of ["start", "end"] as const)
      await expect(scrollCue(page, region, edge), edge).toBeHidden()

    // Far longer than any production path (prod/wmah-llm-auth-gateway/LAG_PROVIDER_API_KEY)
    // and than every other spec's path, so this row and its group's key decide the table's
    // width whatever ran before; and an own-secret row, the tallest kind.
    const long = uniquePath(
      "wmah-llm-auth-gateway-nightly-rotation",
      "LAG_PROVIDER_API_KEY_SECONDARY_REGION"
    )
    const own = uniquePath(OWN_SERVICE_SEGMENT, "WMAH_VAULT_ADMIN_DATABASE_URL")
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    await apiWrite(bob, long, uniqueValue("long"), true)
    await apiWrite(bob, own, uniqueValue("own"), true)
    await bob.context.dispose()
    await page.getByRole("button", { name: "새로고침" }).click()
    await expect(
      page.locator(`tr[data-group="${groupKeyOf(long)}"]`)
    ).toBeVisible()
    // Both reads settled: the list and its 7일 활동.
    await expect(page.getByRole("button", { name: "새로고침" })).toBeEnabled()
    await expect(page.getByTestId("latest-replicated")).toBeVisible()
    await expandAllGroups(page)

    // Precondition that makes the checks able to fail: a phone-wide window scrolls it.
    await page.setViewportSize({ width: phone, height: HEIGHT })
    await expect.poll(overflow).toBeGreaterThan(0)

    // At a desktop width the table scrolls inside its region and the page does not; the
    // region is a named keyboard stop, and the keyboard alone reaches the last column.
    await page.setViewportSize({ width: desktop, height: HEIGHT })
    const scrollable = await overflow()
    expect(scrollable, `at ${desktop}px`).toBeGreaterThan(0)
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth
      )
    ).toBe(true)
    await expect(region).toHaveAttribute("tabindex", "0")
    const age = page.getByRole("columnheader", { name: "활성 후 경과일" })
    // In whole pixels: scrollLeft moves in them, so at the far end a column can still pass
    // the region's edge by a fraction of one.
    const ageInside = async () => {
      const box = await region.boundingBox()
      const head = await age.boundingBox()
      if (box === null || head === null) throw new Error("not laid out")
      return (
        Math.round(head.x) >= Math.round(box.x) &&
        Math.round(head.x + head.width) <= Math.round(box.x + box.width)
      )
    }
    const scrollLeft = () => region.evaluate((element) => element.scrollLeft)
    // A press scrolls smoothly — 40 px over about 130 ms in the lane's Chromium (measured
    // 2026-12-12) — so each one is judged after its scroll has ended: the next check reads
    // where it stopped, never a frame on the way there.
    const SCROLL_END = "__e2eScrollEnd"
    const armScrollEnd = () =>
      region.evaluate((element, key) => {
        Reflect.set(
          window,
          key,
          new Promise<void>((resolve) =>
            element.addEventListener("scrollend", () => resolve(), {
              once: true,
            })
          )
        )
      }, SCROLL_END)
    expect(await ageInside()).toBe(false)
    await region.focus()
    for (let press = 0; !(await ageInside()); press += 1) {
      // Every press moves it, so the overflow bounds how many it takes.
      expect(press, "presses past the overflow").toBeLessThan(scrollable)
      const before = await scrollLeft()
      await armScrollEnd()
      await page.keyboard.press("ArrowRight")
      await expect.poll(scrollLeft).toBeGreaterThan(before)
      await page.evaluate(
        (key) => Reflect.get(window, key) as Promise<void>,
        SCROLL_END
      )
    }

    // The column sizer holds every column: closing every group, which drops their rows,
    // moves none.
    await region.evaluate((element) => {
      element.scrollLeft = 0
    })
    const columns = () =>
      page.locator("thead th").evaluateAll((heads) =>
        heads.map((head) => {
          const box = head.getBoundingClientRect()
          return { x: box.x, width: box.width }
        })
      )
    const open = await columns()
    await page.getByRole("button", { name: "모두 접기" }).click()
    await expect(
      page.locator('tr[data-group][data-expanded="true"]')
    ).toHaveCount(0)
    expect(await columns()).toEqual(open)
    await expandAllGroups(page)

    // Rule 9, row by row, at the width the baselines were measured at.
    const heights = await page.evaluate(
      ({ layout, long, own }) => {
        const height = (row: Element | null) =>
          row === null
            ? null
            : Math.round(row.getBoundingClientRect().height * 10) / 10
        const pathRow = (path: string) =>
          height(document.querySelector(`tr[data-path="${path}"]`))
        return {
          groups: [...document.querySelectorAll("tr[data-group]")].map(height),
          layout: pathRow(layout),
          long: pathRow(long),
          own: pathRow(own),
        }
      },
      { layout: path, long, own }
    )
    expect(heights.groups.length).toBeGreaterThan(0)
    for (const height of heights.groups)
      expect(height, "group row").toBeLessThanOrEqual(STACKED_ROW_MAX_PX)
    expect(heights.layout, "layout path row").toBeLessThanOrEqual(
      STACKED_ROW_MAX_PX
    )
    expect(heights.own, "own-secret row").toBeLessThanOrEqual(
      OWN_SECRET_ROW_MAX_PX
    )
    expect(heights.long, "long path row").toBeLessThanOrEqual(
      LONG_PATH_ROW_MAX_PX
    )

    // A wide window shows the whole table, the long path's group included.
    await page.setViewportSize(WIDE_WINDOW)
    await expect.poll(overflow).toBeLessThanOrEqual(0)
  })

  test("the inventory region shades the edge its hidden columns lie past, and neither once the table fits (#126)", async ({
    page,
    lane,
  }) => {
    const region = page.getByRole("region", { name: "인벤토리 표" })
    const overflow = () =>
      region.evaluate((element) => element.scrollWidth - element.clientWidth)
    const start = scrollCue(page, region, "start")
    const end = scrollCue(page, region, "end")
    const scrollTo = (at: "start" | "middle" | "end") =>
      region.evaluate((element, at) => {
        const most = element.scrollWidth - element.clientWidth
        element.scrollLeft =
          at === "start" ? 0 : at === "end" ? most : Math.round(most / 2)
      }, at)

    // After the test above wrote its long path, a desktop window cannot show the whole
    // table: it runs past the region's right edge.
    const [desktop] = WIDTHS
    await page.setViewportSize({ width: desktop, height: HEIGHT })
    await signIn(page, lane.keyedUrl, "alice", "#/inventory")
    // Both reads settled: the list and its 7일 활동.
    await expect(page.getByRole("button", { name: "새로고침" })).toBeEnabled()
    await expect(page.getByTestId("latest-replicated")).toBeVisible()
    expect(await overflow(), `at ${desktop}px`).toBeGreaterThan(0)

    // At the start, the right edge alone is shaded.
    await expect(end).toBeVisible()
    await expect(start).toBeHidden()
    // Decorative: out of the accessibility tree, never a focus stop, and every pointer
    // event goes through to the table.
    await expect(
      page
        .locator("[data-slot=table-scroll]")
        .filter({ has: region })
        .locator("[data-slot=scroll-cues]")
    ).toHaveAttribute("aria-hidden", "true")
    await expect(end).not.toHaveAttribute("tabindex")
    await expect(end).toHaveCSS("pointer-events", "none")
    // Drawn over the cells, the header's own background included: just inside the region's
    // right edge, the header row is what a pointer reaches, and the cue is drawn above it.
    const stack = await region.evaluate((element) => {
      const cue = element.parentElement?.querySelector<HTMLElement>(
        "[data-slot=scroll-cues] > [data-edge=end]"
      )
      const head = element.querySelector("thead tr")
      if (!cue || !head) return null
      const box = element.getBoundingClientRect()
      const row = head.getBoundingClientRect()
      const x = box.right - 4
      const y = row.top + row.height / 2
      const reached = document.elementFromPoint(x, y)
      cue.style.pointerEvents = "auto"
      const drawnOnTop = document.elementFromPoint(x, y) === cue
      cue.style.pointerEvents = ""
      return { header: Boolean(reached?.closest("thead")), drawnOnTop }
    })
    expect(stack).toEqual({ header: true, drawnOnTop: true })

    // Scrolled part of the way, both edges; at the end, the left edge alone.
    await scrollTo("middle")
    await expect(start).toBeVisible()
    await expect(end).toBeVisible()
    await scrollTo("end")
    await expect(end).toBeHidden()
    await expect(start).toBeVisible()
    await scrollTo("start")
    await expect(start).toBeHidden()
    await expect(end).toBeVisible()

    // A wide window shows the whole table: neither edge is shaded, from wherever it was
    // scrolled to.
    await scrollTo("middle")
    await expect(start).toBeVisible()
    await page.setViewportSize(WIDE_WINDOW)
    await expect.poll(overflow).toBeLessThanOrEqual(0)
    await expect(start).toBeHidden()
    await expect(end).toBeHidden()
  })

  test("the inventory's columns stand as at entry with every group open and after 모두 접기, at every desktop width", async ({
    page,
    lane,
  }) => {
    const columns = () =>
      page.locator("thead th").evaluateAll((heads) =>
        heads.map((head) => {
          const box = head.getBoundingClientRect()
          return { x: box.x, width: box.width }
        })
      )
    const pathRows = page.locator("tr[data-path]")
    for (const [index, width] of INVENTORY_COLUMN_WIDTHS.entries()) {
      await page.setViewportSize({ width, height: HEIGHT })
      // Each width from an entry with no group ever opened: the open groups live in memory
      // only, so a reload starts with every group collapsed again.
      if (index === 0) await signIn(page, lane.keyedUrl, "alice", "#/inventory")
      else await page.reload()
      await expect(page.getByTestId("inventory-count")).toBeVisible()
      // Both reads settled: the list and its 7일 활동.
      await expect(page.getByRole("button", { name: "새로고침" })).toBeEnabled()
      await expect(page.getByTestId("latest-replicated")).toBeVisible()
      await expect(pathRows).toHaveCount(0)
      const entry = await columns()

      await expandAllGroups(page)
      await expect(pathRows).not.toHaveCount(0)
      expect(await columns(), `at ${width}px, every group open`).toEqual(entry)
      await page.getByRole("button", { name: "모두 접기" }).click()
      await expect(pathRows).toHaveCount(0)
      expect(await columns(), `at ${width}px, after 모두 접기`).toEqual(entry)
    }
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

  test("tables keep the ledger density, no centred cell, each kind its corners (rule 9)", async ({
    page,
    lane,
  }) => {
    // An own-secret row, bounded by its own baseline on the inventory.
    const own = uniquePath(OWN_SERVICE_SEGMENT, "WMAH_VAULT_ADMIN_DATABASE_URL")
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    await apiWrite(bob, own, uniqueValue("own"), true)
    await bob.context.dispose()
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    // Desktop: STACKED_ROW_MAX_PX was measured at this width.
    expect(page.viewportSize()?.width).toBe(WIDTHS[0])
    const densities = new Set<string>()
    const seenCorners = new Set<string>()
    const stacked: { screen: string; column: string; own: number }[] = []
    const boundedRows: {
      screen: string
      kind: string
      switchText: string | null
      height: number
    }[] = []
    const measured: { screen: string; name: string | null; density: string }[] =
      []
    const leftAligned: string[] = []
    for (const screen of SCREENS) {
      await goTo(page, screen.hash)
      await expect(page.locator(screen.ready).first()).toBeVisible()
      if (screen.name === "inventory") {
        // The rows measured below, open.
        await expandGroupOf(page, path)
        await expandGroupOf(page, own)
      }
      if (screen.name === "audit") {
        // The histogram's bucket table is drawn only once opened.
        await page.getByRole("button", { name: "표로 보기" }).click()
        await expect(page.locator("tr[data-bucket-row]").first()).toBeVisible()
      }
      const { tables } = await page.evaluate(() => {
        const height = (element: Element) =>
          element.getBoundingClientRect().height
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
        }
      })
      const corners = await measureCorners(page)
      expect(wrongCorners(corners), screen.name).toEqual([])
      for (const { want } of corners) seenCorners.add(want)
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
      // The versions (a reveal row is a tr[data-reveal-row]), this test's active secret and
      // its group's row, and the own-secret row.
      const rows = await page.evaluate(
        ({ selector, columns }) =>
          [...document.querySelectorAll<HTMLElement>(selector)].map((row) => {
            const heads = [
              ...(row.closest("table")?.querySelectorAll("thead th") ?? []),
            ].map((head) => head.textContent?.trim() ?? "")
            return {
              kind:
                row.dataset.group !== undefined
                  ? "group"
                  : row.dataset.ownSecret === "true"
                    ? "own"
                    : row.dataset.path !== undefined
                      ? "path"
                      : "version",
              // An inactive version row carries the switch: its text, or null.
              switchText:
                row
                  .querySelector(
                    "td:last-child button[aria-label^='롤백'], td:last-child button[aria-label^='활성화']"
                  )
                  ?.textContent?.trim() ?? null,
              height: Math.round(row.getBoundingClientRect().height * 10) / 10,
              // A cell's own height — its padding and its content — so a taller cell
              // elsewhere in the row (the actions, when they wrap) cannot mask it.
              cells: [...row.children]
                .map((cell, index) => ({ cell, column: heads[index] }))
                .filter(
                  ({ cell, column }) =>
                    columns.includes(column) &&
                    // A second line: a div of its own, inside an inventory row's reveal
                    // wrapper or straight in the cell.
                    cell.querySelector(
                      ":scope > div:not([data-slot=row-reveal]), :scope > [data-slot=row-reveal] > div > div"
                    ) !== null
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
          selector: `tr[data-version], tr[data-group="${groupKeyOf(path)}"], tr[data-path="${path}"], tr[data-path="${own}"]`,
          columns: STACKED_COLUMNS,
        }
      )
      for (const row of rows) {
        boundedRows.push({
          screen: screen.name,
          kind: row.kind,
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
      const name = `${row.screen} ${row.kind} row ${row.switchText ?? "without a switch"}`
      const bound =
        row.kind === "own" ? OWN_SECRET_ROW_MAX_PX : STACKED_ROW_MAX_PX
      expect(row.height, name).toBeLessThanOrEqual(bound)
    }
    // This test's secret, newest first: the inactive newer version (활성화), the active one,
    // the older one it replaced (롤백); and on the inventory its group's row, its row and
    // the own-secret row. Both switches were the rows' widest content, so both are measured.
    expect(
      boundedRows.map((row) => [row.screen, row.kind, row.switchText])
    ).toEqual([
      ["inventory", "group", null],
      ["inventory", "path", null],
      ["inventory", "own", null],
      ["secret detail", "version", "활성화"],
      ["secret detail", "version", null],
      ["secret detail", "version", "롤백"],
    ])
    // Both densities were measured: the audit table is the compact one.
    expect([...densities].sort()).toEqual(["compact", "default"])
    // Every kind of corner was measured on some screen.
    expect([...seenCorners].sort()).toEqual(["0px", "6px", "8px", "pill"])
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

  test("a dialog, a select's list and a toast have their corners too (rule 9)", async ({
    page,
    lane,
  }) => {
    const expectCorners = async (slots: string[]) => {
      const corners = await measureCorners(page)
      expect(corners.map(({ slot }) => slot)).toEqual(
        expect.arrayContaining(slots)
      )
      expect(wrongCorners(corners)).toEqual([])
    }
    await signIn(page, lane.keyedUrl, "alice", `#/secrets/${path}`)
    await page.getByRole("button", { name: "끄기", exact: true }).click()
    const off = page.getByRole("alertdialog", { name: "경로 끄기" })
    await expect(off).toBeVisible()
    await expectCorners(["alert-dialog-content"])
    // The path search alone is wider (#135): 경로 끄기 keeps sm:max-w-sm, 24rem.
    await waitForAnimations(page)
    expect((await boxOf(off)).width).toBe(384)
    await off.getByRole("button", { name: "취소" }).click()
    await expect(off).toBeHidden()

    await page.keyboard.press("Control+K")
    const search = page.getByRole("dialog", { name: "경로 검색" })
    await expect(search.getByRole("option").first()).toBeVisible()
    await expectCorners(["dialog-content", "input-group", "command-item"])
    // The picked row is marked at its edge in --primary, not by its fill alone.
    const picked = search.locator(
      "[data-slot=command-item][data-selected=true]"
    )
    await expect(picked).toHaveCount(1)
    const [shadow, primary] = await picked.evaluate((row) => {
      const probe = document.createElement("span")
      probe.style.color = "var(--primary)"
      document.body.append(probe)
      const colour = getComputedStyle(probe).color
      probe.remove()
      return [getComputedStyle(row).boxShadow, colour]
    })
    expect(shadow).toContain(`${primary} 2px 0px 0px 0px inset`)
    await page.keyboard.press("Escape")
    await expect(search).toBeHidden()

    await goTo(page, "#/audit")
    await page.getByRole("button", { name: "필터 추가" }).click()
    await page.getByRole("combobox", { name: "result (outcome)" }).click()
    await expect(page.getByRole("option", { name: "전체" })).toBeVisible()
    await expectCorners(["select-trigger", "select-content", "select-item"])
    await page.keyboard.press("Escape")

    // An activation's toast, on a path of its own so the one above keeps its versions.
    const toasted = uniquePath("wmah-layout-toast")
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    await apiWrite(bob, toasted, uniqueValue("toast-active"), true)
    const pending = await apiWrite(
      bob,
      toasted,
      uniqueValue("toast-pending"),
      false
    )
    await bob.context.dispose()
    await goTo(page, `#/secrets/${toasted}`)
    await page
      .getByRole("button", { name: `활성화 · ${pending.version}`, exact: true })
      .click()
    await page
      .getByRole("alertdialog", { name: "버전 활성화" })
      .getByRole("button", { name: `${pending.version} 활성화` })
      .click()
    await expect(
      page
        .locator("[data-slot=toast]")
        .filter({ hasText: `${pending.version} 활성화됨` })
    ).toBeVisible()
    await expectCorners(["toast"])
  })

  test("the overview's 읽기와 변경 takes the body's width at xl, with 최근 감사 이벤트 on a row of its own (#135)", async ({
    page,
    lane,
  }) => {
    const desktop = { width: WIDTHS[0], height: HEIGHT }
    await page.setViewportSize(desktop)
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    const activity = page.getByTestId("activity")
    const recent = page.getByTestId("recent-events")
    const ledger = page
      .locator("[data-slot=card]")
      .filter({ has: page.getByRole("region", { name: "점검 원장 표" }) })
    // Measured with every read drawn: the chart, the latest events and the ledger.
    await expect(activity.getByTestId("activity-plot")).toBeVisible()
    await expect(recent.locator("li[data-event]").first()).toBeVisible()
    await expect(page.getByTestId("series-keyless")).toBeVisible()
    // 1280 px is where xl begins; at 1920 a two-column grid brought back from 2xl on would
    // set the chart beside the card after it again.
    for (const viewport of [desktop, WIDE_WINDOW]) {
      await page.setViewportSize(viewport)
      await waitForAnimations(page)
      const chart = await boxOf(activity)
      const events = await boxOf(recent)
      const verdicts = await boxOf(ledger)
      const at = `at ${viewport.width}px`
      expect(chart.width, `읽기와 변경 as wide as the ledger ${at}`).toBe(
        verdicts.width
      )
      expect(events.width, `최근 감사 이벤트 as wide as the ledger ${at}`).toBe(
        verdicts.width
      )
      expect(
        verdicts.y,
        `the ledger under 읽기와 변경 ${at}`
      ).toBeGreaterThanOrEqual(chart.y + chart.height)
      expect(
        events.y,
        `최근 감사 이벤트 under the ledger ${at}`
      ).toBeGreaterThanOrEqual(verdicts.y + verdicts.height)
      // Right under it, no card between: the body's cards set no CSS order, so the DOM's
      // order is the order on screen.
      expect(
        await ledger.evaluate((card) =>
          card.nextElementSibling?.getAttribute("data-testid")
        ),
        `최근 감사 이벤트 right after the ledger ${at}`
      ).toBe("recent-events")
    }
  })

  test("the path search is 640 px wide on a desktop, centred in a narrow window, and shows production-length paths whole (#135)", async ({
    page,
    lane,
  }) => {
    // Production's longest paths (wmah-infra's manifests, 2026-12-25): an ordinary one,
    // prod/wmah-prefect/PREFECT_SERVER_ENCRYPTION_KEY (47 characters), and an own secret,
    // prod/wmah-vault-admin/WMAH_VAULT_ADMIN_SESSION_KEY (50), which a 자기 시크릿 badge
    // narrows. The seed's longest path (47, an own secret's shape) is shorter still. The
    // lane's env is longer than prod, so each name is cut to make the path exactly as long.
    // Last in this describe, so the inventory test above measures the lane's own groups
    // before these join them.
    const exactPath = (service: string, name: string, length: number) => {
      const prefix = uniquePath(service, "")
      return prefix + name.slice(0, length - prefix.length)
    }
    const general = exactPath(
      "wmah-prefect",
      "PREFECT_SERVER_ENCRYPTION_KEY",
      47
    )
    const own = exactPath(
      OWN_SERVICE_SEGMENT,
      "WMAH_VAULT_ADMIN_SESSION_KEY",
      50
    )
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    await apiWrite(bob, general, uniqueValue("search-general"), true)
    await apiWrite(bob, own, uniqueValue("search-own"), true)
    await bob.context.dispose()

    await page.setViewportSize({ width: WIDTHS[0], height: HEIGHT })
    // The write screen reads no inventory: the path search reads it itself.
    await signIn(page, lane.keyedUrl, "alice", "#/write")
    await expect(page.locator("#write-value")).toBeVisible()
    await page.keyboard.press("Control+K")
    const dialog = page.getByRole("dialog", { name: "경로 검색" })
    const search = dialog.getByRole("combobox", { name: PALETTE_SEARCH_LABEL })
    await expect(search).toBeFocused()
    for (const text of [general, own]) {
      await search.fill(text)
      const row = dialog.getByRole("option").filter({ hasText: text })
      await expect(row).toBeVisible()
      const hidden = await row
        .locator(".truncate")
        .evaluate((element) => element.scrollWidth - element.clientWidth)
      expect(
        hidden,
        `${text}, ${text.length} characters, cut`
      ).toBeLessThanOrEqual(0)
    }

    // 40rem, or the window less 16 px a side; centred either way. The desktop, the tablet,
    // the phone, and a window just wider than sm (40rem) but narrower than 640 + 32 px.
    for (const width of [...WIDTHS, 656]) {
      await page.setViewportSize({ width, height: HEIGHT })
      // The dialog zooms in: its box is read once that is over.
      await waitForAnimations(page)
      const box = await boxOf(dialog)
      const expected = Math.min(640, width - 32)
      expect(box.width, `its width at ${width}px`).toBe(expected)
      expect(box.x, `its left edge at ${width}px`).toBe((width - expected) / 2)
    }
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
