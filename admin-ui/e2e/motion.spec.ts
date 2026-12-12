import type { Page } from "@playwright/test"

import { ROUTE_PENDING_ATTR, SENSITIVE_ATTR } from "../src/lib/constants.ts"
import {
  apiSignIn,
  apiWrite,
  expect,
  settle,
  signIn,
  test,
  uniquePath,
  uniqueValue,
  type Written,
} from "./fixtures.ts"
import { OPERATORS } from "./lane.ts"
import {
  goBack,
  motionLog,
  recordMotion,
  roleMs,
  ROUTE_START_BUDGET_MS,
  ROUTE_START_SAMPLES,
  ROUTE_TRANSITION_MAX_MS,
  screenSettled,
  setHash,
  transitionsSettled,
  type TransitionRecord,
} from "./motion.ts"

// Route changes cross-fade through one view transition (#29, #30, AC6), a revealed value is
// in no frame of the screen being left (D12), and reduced motion turns it all off (#32).

const path = uniquePath("wmah-motion")
const value = uniqueValue("motion")
let written: Written

// What each screen shows once its route is on show.
const READY = {
  overview: '[data-kpi="secrets"]',
  inventory: '[data-testid="inventory-count"]',
  audit: '[data-testid="audit-row-count"]',
  secret: "tr[data-version]",
} as const

function menuLink(page: Page, name: string) {
  return page
    .getByRole("navigation", { name: "주 메뉴" })
    .getByRole("link", { name, exact: true })
}

/** The route changes measured, each with how it is made and what shows when it is done. */
function routeChanges(page: Page) {
  return [
    {
      how: "menu click 개요 → 인벤토리",
      act: () => menuLink(page, "인벤토리").click(),
      ready: READY.inventory,
    },
    {
      how: "hash 인벤토리 → 감사",
      act: () => setHash(page, "#/audit"),
      ready: READY.audit,
    },
    {
      how: "Back 감사 → 인벤토리",
      act: () => goBack(page),
      ready: READY.inventory,
    },
    {
      how: "path link 인벤토리 → 시크릿",
      act: () => page.locator(`tr[data-path="${path}"] a`).click(),
      ready: READY.secret,
    },
    {
      how: "menu click 시크릿 → 개요",
      act: () => menuLink(page, "개요").click(),
      ready: READY.overview,
    },
  ]
}

/** Opens the active version's reveal and shows its value. */
async function reveal(page: Page) {
  await page
    .getByRole("button", { name: `${written.version} 평문 보기` })
    .click()
  const panel = page.getByRole("region", {
    name: `평문 보기 · ${written.version}`,
  })
  await panel.getByLabel("사유").fill("E2E reveal before a navigation")
  await panel.getByRole("button", { name: "평문 보기" }).click()
  await expect(page.getByTestId("revealed-value")).toHaveText(value)
}

async function transitionsSince(
  page: Page,
  count: number
): Promise<TransitionRecord[]> {
  return (await motionLog(page)).transitions.slice(count)
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2
}

test.describe("motion", () => {
  test.beforeAll(async ({ lane }) => {
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    written = await apiWrite(bob, path, value, true)
    await bob.context.dispose()
  })

  test.beforeEach(async ({ page }) => {
    await recordMotion(page)
  })

  test("a route change runs one short view transition, started within the response budget; loading and signing in or out run none", async ({
    page,
    lane,
  }) => {
    // ROUTE_START_SAMPLES rounds of five route changes, each waiting for its transition to
    // finish: on a loaded lane host that passes the default 60 s. slow() triples the
    // budget; no check is relaxed.
    test.slow()
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    await expect(page.locator(READY.overview)).toBeVisible()
    await settle(page)
    expect(
      (await motionLog(page)).transitions,
      "first load and sign-in"
    ).toEqual([])
    await page.reload()
    await expect(page.locator(READY.overview)).toBeVisible()
    await settle(page)
    expect((await motionLog(page)).transitions, "a reload").toEqual([])

    // Fonts cached: every screen measured has been drawn once and every face has loaded,
    // so no transition waits on a font (React holds the old frame for one, up to 500 ms).
    for (const hash of ["#/inventory", "#/audit", `#/secrets/${path}`]) {
      await setHash(page, hash)
      await expect(page.locator("main h1").first()).toBeVisible()
      await transitionsSettled(page)
    }
    await setHash(page, "#/overview")
    await expect(page.locator(READY.overview)).toBeVisible()
    await transitionsSettled(page)
    expect(
      await page.evaluate(async () => (await document.fonts.ready).status)
    ).toBe("loaded")

    const exitMs = await roleMs(page, "--motion-route-exit")
    const enterMs = await roleMs(page, "--motion-route-enter")
    const changes = routeChanges(page)
    const start = (await motionLog(page)).transitions.length
    const samples: {
      how: string
      round: number
      actionToCallMs: number
      actionToReadyMs: number
    }[] = []
    // The five changes end on the screen they start from (개요), so each round starts
    // where the last one ended, without a reload.
    for (let round = 0; round < ROUTE_START_SAMPLES; round++) {
      for (const change of changes) {
        const name = `${change.how} #${round + 1}`
        await screenSettled(page)
        const before = (await motionLog(page)).transitions.length
        await change.act()
        await expect(page.locator(change.ready).first()).toBeVisible()
        await transitionsSettled(page)
        const records = await transitionsSince(page, before)
        expect(records, name).toHaveLength(1)
        const [record] = records
        expect(record.actionAt, name).not.toBeNull()
        expect(record.readyAt, name).not.toBeNull()
        samples.push({
          how: change.how,
          round,
          actionToCallMs: record.calledAt - (record.actionAt ?? 0),
          actionToReadyMs: (record.readyAt ?? 0) - (record.actionAt ?? 0),
        })
        // The stylesheet's parts: the screen left fades out over the exit role,
        // everything else (the screen shown, the page's own cross-fade) over the enter
        // role.
        const styled = record.parts.filter((part) => part.css)
        const exits = styled.filter(
          (part) =>
            part.pseudo?.startsWith("::view-transition-old(") &&
            part.pseudo !== "::view-transition-old(root)"
        )
        expect(exits.length, `${name}: the screen left`).toBeGreaterThan(0)
        expect(
          styled.some(
            (part) =>
              part.pseudo?.startsWith("::view-transition-new(") &&
              part.pseudo !== "::view-transition-new(root)"
          ),
          `${name}: the screen shown`
        ).toBe(true)
        for (const part of styled) {
          const role = exits.includes(part) ? exitMs : enterMs
          expect(part.duration, `${name}: ${part.pseudo}`).toBe(role)
        }
        // React's own parts (hiding an unchanged page) are instant.
        for (const part of record.parts.filter((part) => !part.css)) {
          expect(part.duration, `${name}: ${part.pseudo}`).toBe(0)
        }
        for (const part of record.parts) {
          expect(part.duration, `${name}: ${part.pseudo}`).toBeLessThanOrEqual(
            ROUTE_TRANSITION_MAX_MS
          )
        }
      }
    }
    const medians = changes.map(({ how }) => ({
      how,
      actionToReadyMs: median(
        samples
          .filter((sample) => sample.how === how)
          .map((sample) => sample.actionToReadyMs)
      ),
    }))
    await test.info().attach("action-to-ready", {
      body: JSON.stringify({ samples, medians }),
      contentType: "application/json",
    })
    for (const { how, actionToReadyMs } of medians) {
      expect(
        actionToReadyMs,
        `${how}: median action → ready of ${ROUTE_START_SAMPLES}`
      ).toBeLessThanOrEqual(ROUTE_START_BUDGET_MS)
    }

    // Signing out and in again changes no route: no transition.
    await page.getByRole("button", { name: "로그아웃" }).click()
    await expect(page.getByRole("button", { name: "로그인" })).toBeVisible()
    await page.getByLabel("운영자").fill("alice")
    await page.getByLabel("비밀번호").fill(OPERATORS.alice)
    await page.getByRole("button", { name: "로그인" }).click()
    await expect(page.locator(READY.overview)).toBeVisible()
    await settle(page)
    expect(
      await transitionsSince(page, start),
      "one per route change, none for signing out and in"
    ).toHaveLength(changes.length * ROUTE_START_SAMPLES)
  })

  test("a revealed value is hidden in the frame a navigation starts, and gone before the old screen is captured", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", `#/secrets/${path}`)
    await expect(page.locator(READY.secret).first()).toBeVisible()
    // Registered after the app's own listener (it navigates) and before the panel's (it
    // drops the value), so it sees the urgent commit with the value still in the DOM.
    await page.evaluate(
      ({ pendingAttr, sensitiveAttr }) => {
        const samples: { pending: boolean; sensitive: string[] }[] = []
        Reflect.set(window, "__e2eHashSamples", samples)
        window.addEventListener("hashchange", () =>
          samples.push({
            pending: document.documentElement.hasAttribute(pendingAttr),
            sensitive: [...document.querySelectorAll(`[${sensitiveAttr}]`)].map(
              (node) => getComputedStyle(node).visibility
            ),
          })
        )
      },
      { pendingAttr: ROUTE_PENDING_ATTR, sensitiveAttr: SENSITIVE_ATTR }
    )
    await reveal(page)
    const before = (await motionLog(page)).transitions.length

    await setHash(page, "#/inventory")
    await expect(page.locator(READY.inventory)).toBeVisible()
    await transitionsSettled(page)
    expect(
      await page.evaluate(() => Reflect.get(window, "__e2eHashSamples"))
    ).toEqual([{ pending: true, sensitive: ["hidden"] }])
    const records = await transitionsSince(page, before)
    expect(records).toHaveLength(1)
    // At the call the old screen is still in the DOM; the value is hidden, or gone.
    expect(records[0].pendingAtCall).toBe(true)
    for (const visibility of records[0].sensitiveAtCall)
      expect(visibility).toBe("hidden")
    await expect(page.getByTestId("revealed-value")).toHaveCount(0)
    expect(
      await page.evaluate(
        (attr) => document.documentElement.hasAttribute(attr),
        ROUTE_PENDING_ATTR
      )
    ).toBe(false)
  })

  test("a revealed value is dropped on every hashchange, even one that replaces no screen", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", `#/secrets/${path}`)
    await expect(page.locator(READY.secret).first()).toBeVisible()
    await reveal(page)
    const before = (await motionLog(page)).transitions.length

    // Away and back in one task: both hashchange events find the hash back where it was,
    // so the route never changes and the screen is not remounted.
    await page.evaluate((away) => {
      const back = window.location.hash
      window.location.hash = away
      window.location.hash = back
    }, "#/inventory")
    await expect(page.getByTestId("revealed-value")).toHaveCount(0)
    await expect(page.getByTestId("reveal-hidden")).toBeVisible()
    await settle(page)
    expect(await transitionsSince(page, before), "no route change").toEqual([])
    await expect(page.getByRole("heading", { name: path })).toBeVisible()
  })

  test("a navigation superseded before it lands brings no revealed value back", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", `#/secrets/${path}`)
    await expect(page.locator(READY.secret).first()).toBeVisible()
    await reveal(page)
    const before = (await motionLog(page)).transitions.length

    // Back to this path the moment the navigation away has made its urgent commit, from
    // inside the page — so it lands after that commit and before the deferred one.
    await page.evaluate(
      ({ attr, away }) => {
        const back = window.location.hash
        const observer = new MutationObserver(() => {
          if (!document.documentElement.hasAttribute(attr)) return
          observer.disconnect()
          Reflect.set(window, "__e2eSuperseded", true)
          window.location.hash = back
        })
        observer.observe(document.documentElement, {
          attributes: true,
          attributeFilter: [attr],
        })
        window.location.hash = away
      },
      { attr: ROUTE_PENDING_ATTR, away: "#/inventory" }
    )
    await expect
      .poll(() => page.evaluate(() => Reflect.get(window, "__e2eSuperseded")))
      .toBe(true)
    await settle(page)
    await transitionsSettled(page)
    expect(await page.evaluate(() => window.location.hash)).toBe(
      `#/secrets/${path}`
    )
    await expect(page.getByRole("heading", { name: path })).toBeVisible()
    await expect(page.getByTestId("revealed-value")).toHaveCount(0)
    for (const record of await transitionsSince(page, before))
      for (const visibility of record.sensitiveAtCall)
        expect(visibility).toBe("hidden")
  })

  test("under reduced motion a route change runs no animation or transition", async ({
    page,
    lane,
  }) => {
    await page.emulateMedia({ reducedMotion: "reduce" })
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    await expect(page.locator(READY.overview)).toBeVisible()
    const changes = routeChanges(page)
    const before = (await motionLog(page)).transitions.length
    for (const change of changes) {
      await change.act()
      await expect(page.locator(change.ready).first()).toBeVisible()
      await transitionsSettled(page)
    }
    const records = await transitionsSince(page, before)
    // Sampled at every call, ready and finish: the sampler ran on each change.
    expect(records).toHaveLength(changes.length)
    for (const record of records) {
      expect(record.running).toEqual([])
      expect(record.parts.filter((part) => part.duration > 0)).toEqual([])
    }
    expect(
      await page.evaluate(
        () =>
          document.documentElement
            .getAnimations({ subtree: true })
            .filter(
              (animation) =>
                animation.playState === "running" &&
                Number(animation.effect?.getTiming().duration ?? 0) > 0
            ).length
      )
    ).toBe(0)
  })
})
