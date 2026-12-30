import type { Page } from "@playwright/test"

import {
  AUDIT_BUCKETS_PATH,
  AUDIT_PATH,
  CONTENT_ENTER_ATTR,
  ROUTE_CLIP_SIDE_OUTSET_PX,
  ROUTE_PENDING_ATTR,
  SECRETS_PATH,
  SENSITIVE_ATTR,
  SKELETON_DEFAULT_ROWS,
  STALE_STATUS_TEXT,
} from "../src/lib/constants.ts"
import {
  apiSignIn,
  apiWrite,
  expandGroupOf,
  expect,
  pathIn,
  pgExec,
  settle,
  signIn,
  test,
  uniqueGroup,
  uniquePath,
  uniqueValue,
  type Written,
} from "./fixtures.ts"
import { OPERATORS } from "./lane.ts"
import {
  finishTransitions,
  freezeAnimations,
  goBack,
  motionLog,
  recordMotion,
  roleMs,
  ROUTE_TRANSITION_MAX_MS,
  seekTransitions,
  setHash,
  transitionsOf,
  transitionsSettled,
  type TransitionRecord,
} from "./motion.ts"

// Route changes cross-fade through one view transition, a revealed value is
// in no frame of the screen being left, one inventory group opens and closes over its
// role while opening or closing every group is instant, and reduced motion turns it
// all off.

const path = uniquePath("wmah-motion")
const value = uniqueValue("motion")
let written: Written

// What each screen shows once its route is on show.
const READY = {
  overview: '[data-kpi="secrets"]',
  inventory: '[data-testid="inventory-count"]',
  // The inventory with its 7일 활동 drawn: the entry is measured with the cell.
  inventoryDrawn: '[data-testid="activity-totals"]',
  audit: '[data-testid="audit-row-count"]',
  secret: "tr[data-version]",
} as const

// web.dev's "good" Cumulative Layout Shift, https://web.dev/articles/cls: a secret's page
// going from its skeletons to its content moves no more than this, every entry counted,
// those after an input included.
const LAYOUT_SHIFT_GOOD_MAX = 0.1
// A card's height across its skeleton's release, in CSS px: within a pixel.
const CARD_HEIGHT_TOLERANCE_PX = 1
// A table header label's x across its skeleton's release, in CSS px: within a pixel.
const HEADER_LABEL_TOLERANCE_PX = 1
// Frames sampled while a read is held, before it is let go: enough to catch a spinner or a
// pulse that would run.
const HELD_FRAMES = 5

type EntryLog = {
  // The sum of every layout-shift entry.
  shift: number
  // Frames and DOM changes with the secret's page drawn, and those without its history card.
  drawn: number
  withoutHistory: number
  // Each fade that started: the card it is in, whether a table header fades with it, and
  // its duration.
  fades: { card: string | null; header: boolean; duration: number }[]
}

const ENTRY_KEY = "__e2eEntry"

/**
 * From now on, records how the page for `path` is drawn: the layout shifts, whether its
 * 활성 전환 이력 card is there in each frame and DOM change, and every content fade.
 */
async function watchEntry(page: Page, path: string) {
  await page.evaluate(
    ({ key, heading, enterAttr }) => {
      const log: EntryLog = {
        shift: 0,
        drawn: 0,
        withoutHistory: 0,
        fades: [],
      }
      Reflect.set(window, key, log)
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries())
          log.shift += (entry as PerformanceEntry & { value: number }).value
      }).observe({ type: "layout-shift" })
      const titleOf = (element: Element | null) =>
        element?.querySelector('[data-slot="card-title"]')?.textContent ?? null
      const sample = () => {
        if (document.querySelector("main h1")?.textContent !== heading) return
        log.drawn += 1
        const cards = [...document.querySelectorAll('main [data-slot="card"]')]
        if (!cards.some((card) => titleOf(card) === "활성 전환 이력"))
          log.withoutHistory += 1
      }
      new MutationObserver(sample).observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      })
      const frame = () => {
        sample()
        requestAnimationFrame(frame)
      }
      requestAnimationFrame(frame)
      document.addEventListener(
        "animationstart",
        (event) => {
          const target = event.target
          if (!(target instanceof Element) || !target.hasAttribute(enterAttr))
            return
          const animation = target
            .getAnimations()
            .find(
              (item) =>
                item instanceof CSSAnimation &&
                item.animationName === event.animationName
            )
          log.fades.push({
            card: titleOf(target.closest('[data-slot="card"]')),
            header: target.querySelector("thead") !== null,
            duration: Number(animation?.effect?.getTiming().duration ?? 0),
          })
        },
        { capture: true }
      )
    },
    { key: ENTRY_KEY, heading: path, enterAttr: CONTENT_ENTER_ATTR }
  )
}

async function entryLog(page: Page): Promise<EntryLog> {
  return await page.evaluate(
    (key) => Reflect.get(window, key) as EntryLog,
    ENTRY_KEY
  )
}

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
      ready: READY.inventoryDrawn,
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
      // The link is in the path's group; a group already open stays so.
      act: async () => {
        await expandGroupOf(page, path)
        await page.locator(`tr[data-path="${path}"] a`).click()
      },
      ready: READY.secret,
    },
    {
      how: "menu click 시크릿 → 개요",
      act: () => menuLink(page, "개요").click(),
      ready: READY.overview,
    },
  ]
}

type StillLog = {
  // What the test is doing now, as stillPhase last named it.
  phase: string
  // Frames and DOM changes sampled in each phase.
  samples: Record<string, number>
  // Every animation or transition found running with a duration.
  running: { phase: string; target: string; name: string; duration: number }[]
}

const STILL_KEY = "__e2eStill"

/**
 * From the next document on, samples every frame and every DOM change for an animation or a
 * transition running with a duration — view-transition parts included — under the phase
 * stillPhase named last.
 */
async function watchStillness(page: Page) {
  await page.addInitScript((key) => {
    const log: StillLog = { phase: "load", samples: {}, running: [] }
    Reflect.set(window, key, log)
    const sample = () => {
      log.samples[log.phase] = (log.samples[log.phase] ?? 0) + 1
      for (const animation of document.documentElement.getAnimations({
        subtree: true,
      })) {
        const effect = animation.effect as KeyframeEffect | null
        const duration = Number(effect?.getTiming().duration ?? 0)
        if (animation.playState !== "running" || !(duration > 0)) continue
        const target = effect?.target ?? null
        log.running.push({
          phase: log.phase,
          target: `${target?.tagName.toLowerCase() ?? ""}${
            target?.getAttribute("data-slot") ?? ""
          }${effect?.pseudoElement ?? ""}`,
          name:
            animation instanceof CSSAnimation
              ? animation.animationName
              : animation instanceof CSSTransition
                ? animation.transitionProperty
                : "script",
          duration,
        })
      }
    }
    const start = () => {
      new MutationObserver(sample).observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      })
      const frame = () => {
        sample()
        requestAnimationFrame(frame)
      }
      requestAnimationFrame(frame)
    }
    if (document.documentElement) start()
    else document.addEventListener("DOMContentLoaded", start)
  }, STILL_KEY)
}

async function stillLog(page: Page): Promise<StillLog> {
  return await page.evaluate(
    (key) => Reflect.get(window, key) as StillLog,
    STILL_KEY
  )
}

async function stillPhase(page: Page, phase: string) {
  await page.evaluate(
    ({ key, phase }) => {
      ;(Reflect.get(window, key) as StillLog).phase = phase
    },
    { key: STILL_KEY, phase }
  )
}

/** Waits until HELD_FRAMES more frames or DOM changes have been sampled in `phase`. */
async function sampleHeld(page: Page, phase: string) {
  const from = (await stillLog(page)).samples[phase] ?? 0
  await expect
    .poll(async () => (await stillLog(page)).samples[phase] ?? 0)
    .toBeGreaterThanOrEqual(from + HELD_FRAMES)
}

/**
 * Holds every request `matches` until released; each then goes on to the real backend, as
 * auth.spec.ts holds a read. Nothing is answered for them.
 */
async function holdReads(page: Page, matches: (url: URL) => boolean) {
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

// Read rows that make the 24-hour audit page several windows tall.
const CLIP_SEEDED_ROWS = 60
// A snapshot redrawn by the compositor may round a blended pixel one level (of 255) off
// the frame it copied; a misplaced or missing snapshot differs by far more.
const SNAPSHOT_CHANNEL_TOLERANCE = 1

/** The largest difference of one colour channel between two same-sized PNG screenshots,
 * decoded on a blank page (the app's CSP admits no data: image). */
async function maxChannelDifference(page: Page, a: Buffer, b: Buffer) {
  const blank = await page.context().newPage()
  try {
    return await blank.evaluate(
      async ([first, second]) => {
        const pixels = async (base64: string) => {
          const bitmap = await createImageBitmap(
            await (await fetch(`data:image/png;base64,${base64}`)).blob()
          )
          const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
          const context = canvas.getContext("2d")
          if (context === null) throw new Error("no 2d context")
          context.drawImage(bitmap, 0, 0)
          return context.getImageData(0, 0, bitmap.width, bitmap.height).data
        }
        const [x, y] = await Promise.all([pixels(first), pixels(second)])
        if (x.length !== y.length) return Infinity
        let max = 0
        for (let i = 0; i < x.length; i++)
          max = Math.max(max, Math.abs(x[i] - y[i]))
        return max
      },
      [a.toString("base64"), b.toString("base64")]
    )
  } finally {
    await blank.close()
  }
}

/** A computed `inset(...)` clip-path as its four insets in px: top, right, bottom, left.
 * An inset written `calc(100% - Npx)` is resolved against `height`, the box's height. */
function insetsOf(clipPath: string, height: number): number[] {
  const values = (clipPath.match(/^inset\((.*)\)$/)?.[1] ?? "")
    .match(/calc\([^)]*\)|\S+/g)
    ?.map((value) => {
      const fromFoot = value.match(/^calc\(100% - (-?[\d.]+)px\)$/)
      return fromFoot
        ? height - Number.parseFloat(fromFoot[1])
        : Number.parseFloat(value)
    }) ?? [NaN]
  const [top = NaN, right = top, bottom = top, left = right] = values
  return [top, right, bottom, left]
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

  test("a route change runs one short view transition whose parts last their role tokens; loading and signing in or out run none", async ({
    page,
    lane,
  }) => {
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
      // Opened here, so the path link below is one click: no group opens during the round.
      if (hash === "#/inventory") await expandGroupOf(page, path)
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
    // Latency is judged against the base on the same lane (the user's decision for #115,
    // 「전후 차이로 판정」), not here: action → ready is recorded for the record only.
    const samples: {
      how: string
      actionToCallMs: number
      actionToReadyMs: number
    }[] = []
    for (const change of changes) {
      const before = (await motionLog(page)).transitions.length
      await change.act()
      await expect(page.locator(change.ready).first()).toBeVisible()
      await transitionsSettled(page)
      const records = await transitionsSince(page, before)
      expect(records, change.how).toHaveLength(1)
      const [record] = records
      expect(record.actionAt, change.how).not.toBeNull()
      expect(record.readyAt, change.how).not.toBeNull()
      samples.push({
        how: change.how,
        actionToCallMs: record.calledAt - (record.actionAt ?? 0),
        actionToReadyMs: (record.readyAt ?? 0) - (record.actionAt ?? 0),
      })
      // The stylesheet's parts: the screen left fades out over the exit role, everything
      // else (the screen shown, the page's own cross-fade) over the enter role.
      const styled = record.parts.filter((part) => part.css)
      const exits = styled.filter(
        (part) =>
          part.pseudo?.startsWith("::view-transition-old(") &&
          part.pseudo !== "::view-transition-old(root)"
      )
      expect(exits.length, `${change.how}: the screen left`).toBeGreaterThan(0)
      expect(
        styled.some(
          (part) =>
            part.pseudo?.startsWith("::view-transition-new(") &&
            part.pseudo !== "::view-transition-new(root)"
        ),
        `${change.how}: the screen shown`
      ).toBe(true)
      for (const part of styled) {
        const role = exits.includes(part) ? exitMs : enterMs
        expect(part.duration, `${change.how}: ${part.pseudo}`).toBe(role)
      }
      // React's own parts (hiding an unchanged page) are instant.
      for (const part of record.parts.filter((part) => !part.css)) {
        expect(part.duration, `${change.how}: ${part.pseudo}`).toBe(0)
      }
      for (const part of record.parts) {
        expect(
          part.duration,
          `${change.how}: ${part.pseudo}`
        ).toBeLessThanOrEqual(ROUTE_TRANSITION_MAX_MS)
      }
    }
    await test.info().attach("action-to-ready", {
      body: JSON.stringify(samples),
      contentType: "application/json",
    })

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
    ).toHaveLength(changes.length)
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
    // The screen kept is not left clipped to the window it was leaving.
    expect(
      await page.evaluate(() => {
        const screen = document.querySelector("main")?.lastElementChild
        return screen ? getComputedStyle(screen).clipPath : null
      })
    ).toBe("none")
    await expect(page.getByTestId("revealed-value")).toHaveCount(0)
    for (const record of await transitionsSince(page, before))
      for (const visibility of record.sensitiveAtCall)
        expect(visibility).toBe("hidden")
  })

  test("a screen left from a scroll is clipped to the window for its snapshot, and the transition starts from what the window showed", async ({
    page,
    lane,
  }) => {
    // An audit page several windows tall: read rows on this test's path, removed after.
    const idPrefix = `e2e-motion-clip-${Date.now()}-`
    pgExec(`insert into vault_audit.audit_events (stream_entry_id, event_type, occurred_at,
        secret_path, version, provenance, operation, prefix, actor, outcome, is_lifecycle,
        can_decrypt, reason, prior_active_version, active_version)
      select '${idPrefix}' || i, 'read_access', now() - (i * interval '10 minutes'), '${path}',
             '${written.version}', 'batch_bootstrap', 'read', null, null, 'ok', false, true,
             null, null, null
      from generate_series(1, ${CLIP_SEEDED_ROWS}) as i;`)
    try {
      await signIn(page, lane.keyedUrl, "alice", "#/audit")
      await expect(page.locator(READY.audit)).toBeVisible()
      await settle(page)
      // One window down: part of the screen lies above the window and part below it.
      const scroll = await page.evaluate(() => {
        window.scrollTo(0, window.innerHeight)
        return {
          y: window.scrollY,
          below:
            document.documentElement.scrollHeight -
            window.scrollY -
            window.innerHeight,
        }
      })
      expect(scroll.y).toBeGreaterThan(0)
      expect(scroll.below).toBeGreaterThan(0)
      // The icons are left out of the comparison. Chrome draws a long table in tiles, and an
      // icon cut by a tile's edge is antialiased otherwise on the page than in its snapshot
      // (45 levels on five pixels of one chevron); text and boxes are drawn alike in both.
      await page.evaluate(() => {
        for (const icon of document.querySelectorAll<SVGElement>("main svg"))
          icon.style.visibility = "hidden"
      })
      // The main column as the window shows it (the menu marks the destination at once).
      const column = await page.evaluate(() => {
        const box = document.querySelector("main")?.getBoundingClientRect()
        return {
          x: box?.left ?? 0,
          y: 0,
          width: box?.width ?? 0,
          height: window.innerHeight,
        }
      })
      const shown = await page.screenshot({ clip: column })
      const before = (await motionLog(page)).transitions.length

      // Held at its first frame: every old image at full opacity, every new one at none.
      const thaw = await freezeAnimations(page)
      await setHash(page, "#/overview")
      await expect
        .poll(
          async () => (await transitionsSince(page, before))[0]?.readyAt ?? null
        )
        .not.toBeNull()
      const first = await page.screenshot({ clip: column })
      await thaw()
      await expect(page.locator(READY.overview)).toBeVisible()
      await transitionsSettled(page)

      const [record] = await transitionsSince(page, before)
      const leaving = record.leavingAtCall
      expect(
        leaving,
        "the screen left is in the DOM at the call"
      ).not.toBeNull()
      if (leaving === null) return
      // Clipped to the window: the part above it and the part below it, no more.
      const [top, right, bottom, left] = insetsOf(
        leaving.clipPath,
        leaving.height
      )
      expect(top).toBeCloseTo(Math.max(0, -leaving.top), 1)
      expect(bottom).toBeCloseTo(
        Math.max(0, leaving.bottom - leaving.windowHeight),
        1
      )
      expect(top).toBeGreaterThan(0)
      expect(bottom).toBeGreaterThan(0)
      // ... and to the sides nothing, the cards' shadow included: the clip reaches past them.
      expect([right, left]).toEqual([
        -ROUTE_CLIP_SIDE_OUTSET_PX,
        -ROUTE_CLIP_SIDE_OUTSET_PX,
      ])
      // The snapshot keeps what the window showed, where it showed it.
      expect(
        await maxChannelDifference(page, first, shown),
        "the first frame shows the main column as it was"
      ).toBeLessThanOrEqual(SNAPSHOT_CHANNEL_TOLERANCE)
    } finally {
      pgExec(
        `delete from vault_audit.audit_events where stream_entry_id like '${idPrefix}%';`
      )
    }
  })

  test("a screen that grows shorter before its snapshot (a revealed value dropped) stays clipped to the window, not above its foot", async ({
    page,
    lane,
  }) => {
    await signIn(page, lane.keyedUrl, "alice", `#/secrets/${path}`)
    await expect(page.locator(READY.secret).first()).toBeVisible()
    await reveal(page)
    // The window's foot halfway down the screen, so the screen runs on below it.
    const screen = await page.evaluate(() => {
      const box = document
        .querySelector("main")
        ?.lastElementChild?.getBoundingClientRect()
      return { top: box?.top ?? 0, bottom: box?.bottom ?? 0 }
    })
    const width = page.viewportSize()?.width ?? 0
    await page.setViewportSize({
      width,
      height: Math.round((screen.top + screen.bottom) / 2),
    })
    await settle(page)
    const heightBefore = await page.evaluate(
      () =>
        document
          .querySelector("main")
          ?.lastElementChild?.getBoundingClientRect().height ?? 0
    )
    const before = (await motionLog(page)).transitions.length

    // The same hashchange drops the value, after the clip is set and before the capture.
    await setHash(page, "#/inventory")
    await expect(page.locator(READY.inventory)).toBeVisible()
    await transitionsSettled(page)

    const [record] = await transitionsSince(page, before)
    const leaving = record.leavingAtCall
    expect(leaving, "the screen left is in the DOM at the call").not.toBeNull()
    if (leaving === null) return
    expect(
      leaving.height,
      "the screen grew shorter before the call"
    ).toBeLessThan(heightBefore)
    expect(leaving.bottom, "it still runs on below the window").toBeGreaterThan(
      leaving.windowHeight
    )
    // Clipped at the window's foot as it is at the call: nothing the window shows is cut.
    const [top, , bottom] = insetsOf(leaving.clipPath, leaving.height)
    expect(top).toBeCloseTo(Math.max(0, -leaving.top), 1)
    expect(bottom).toBeCloseTo(leaving.bottom - leaving.windowHeight, 1)
  })

  test("one group opens and closes over the group-toggle role, its first open too, and 모두 펼치기 and 모두 접기 start no transition", async ({
    page,
    lane,
  }) => {
    const group = uniqueGroup("wmah-motion-group")
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    for (const name of ["FIRST", "SECOND"])
      await apiWrite(bob, pathIn(group, name), uniqueValue("group"), true)
    await bob.context.dispose()
    await signIn(page, lane.keyedUrl, "alice", "#/inventory")
    const toggle = page.locator(`tr[data-group="${group.key}"] button`)
    const rows = page.locator(`tr[data-group-of="${group.key}"]`)
    // The group's own row and its path rows: everything one toggle moves.
    const moved = page.locator(
      `tr[data-group="${group.key}"], tr[data-group-of="${group.key}"]`
    )
    const table = page.getByRole("region", { name: "인벤토리 표" })
    const animationsIn = () =>
      table.evaluate(
        (element) => element.getAnimations({ subtree: true }).length
      )
    const heights = () =>
      rows.evaluateAll((list) =>
        list.map((row) => row.getBoundingClientRect().height)
      )
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    const toggleMs = await roleMs(page, "--motion-group-toggle")
    // What a toggle animates: the rows' opacity, visibility and bottom border, the cells'
    // padding and height, and each cell's reveal wrapper.
    const animated = [
      "opacity",
      "visibility",
      "border-bottom-width",
      "padding-top",
      "padding-bottom",
      "height",
      "grid-template-rows",
    ]

    // Its first open: its rows are not drawn before it.
    await expect(rows).toHaveCount(0)

    // Every clock held, so each transition waits at its start until it is seeked.
    let thaw = await freezeAnimations(page)
    await toggle.click()
    const opening = await transitionsOf(moved)
    expect(opening.map((item) => item.property)).toEqual(
      expect.arrayContaining(animated)
    )
    for (const item of opening)
      expect(item.duration, `open: ${item.property}`).toBe(toggleMs)
    expect(await seekTransitions(moved, 0.5)).toBe(opening.length)
    const [half] = await heights()
    await finishTransitions(moved)
    const [full] = await heights()
    // Halfway open, the first row is part of its height: it grows, it does not jump.
    expect(half).toBeGreaterThan(0)
    expect(half).toBeLessThan(full)

    await toggle.click()
    const closing = await transitionsOf(moved)
    expect(closing.map((item) => item.property)).toEqual(
      expect.arrayContaining(animated)
    )
    for (const item of closing)
      expect(item.duration, `close: ${item.property}`).toBe(toggleMs)
    await thaw()
    // Closed once the transitions have run out: no height, collapsed.
    await expect.poll(async () => (await transitionsOf(moved)).length).toBe(0)
    const closed = await heights()
    expect(closed.reduce((sum, height) => sum + height, 0)).toBeLessThan(1)
    await expect(rows.first()).toHaveCSS("visibility", "collapse")

    // Opened again, the rows its first open drew grow over the same role.
    thaw = await freezeAnimations(page)
    await toggle.click()
    const reopening = await transitionsOf(moved)
    expect(reopening.map((item) => item.property)).toEqual(
      expect.arrayContaining(animated)
    )
    for (const item of reopening)
      expect(item.duration, `open again: ${item.property}`).toBe(toggleMs)
    expect(await seekTransitions(moved, 0.5)).toBe(reopening.length)
    const [halfAgain] = await heights()
    await finishTransitions(moved)
    const [fullAgain] = await heights()
    expect(halfAgain).toBeGreaterThan(0)
    expect(halfAgain).toBeLessThan(fullAgain)
    await thaw()

    // 모두 펼치기 and 모두 접기: every row at once, no transition at all.
    thaw = await freezeAnimations(page)
    for (const name of ["모두 펼치기", "모두 접기"]) {
      await page.getByRole("button", { name }).click()
      expect(await animationsIn(), name).toBe(0)
    }
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    // 모두 접기 dropped its rows, so the open below is a first open again.
    await expect(rows).toHaveCount(0)

    // Under reduced motion one group's toggle is instant too.
    await page.emulateMedia({ reducedMotion: "reduce" })
    await toggle.click()
    await expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(await animationsIn(), "reduced motion").toBe(0)
    await expect(rows.first()).toBeVisible()
    await thaw()
  })

  test("a secret's page read while held keeps its 버전 card's height, has its history card from the first frame, barely moves, and fades its content in once", async ({
    page,
    lane,
  }) => {
    // Two versions, more than the skeleton's default: its rows must come from the
    // inventory read for the card to keep its height.
    const entry = uniquePath("wmah-motion-entry")
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    await apiWrite(bob, entry, uniqueValue("entry"), false)
    await apiWrite(bob, entry, uniqueValue("entry"), true)
    await bob.context.dispose()
    expect(SKELETON_DEFAULT_ROWS).toBeLessThan(2)
    await signIn(page, lane.keyedUrl, "alice", "#/inventory")
    await expect(page.locator(READY.inventoryDrawn).first()).toBeVisible()
    await expandGroupOf(page, entry)
    const link = page.locator(`tr[data-path="${entry}"] a`)
    const versionsCard = page.locator('main [data-slot="card"]').filter({
      has: page.locator('[data-slot="card-title"]', { hasText: /^버전$/ }),
    })
    const height = () =>
      versionsCard.evaluate((card) => card.getBoundingClientRect().height)
    const landed = async () => {
      await expect(page.locator(READY.secret).first()).toBeVisible()
      await expect(
        page
          .getByTestId("version-history-list")
          .or(page.getByTestId("version-history-empty"))
      ).toBeVisible()
      await expect(
        page.getByTestId("secret-recent-audit").or(page.getByText("기록 없음"))
      ).toBeVisible()
      await transitionsSettled(page)
      // Fades and any late shift have run their course.
      await settle(page)
    }

    // The detail read is held (as auth.spec.ts holds it) and then sent on, unanswered by us.
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let requested!: () => void
    const arrived = new Promise<void>((resolve) => {
      requested = resolve
    })
    let onward: Promise<void> | null = null
    const isDetail = (url: URL) => url.pathname === `${SECRETS_PATH}/${entry}`
    await page.route(isDetail, (route) => {
      requested()
      onward = held.then(() => route.continue())
      return onward
    })
    await watchEntry(page, entry)
    await link.click()
    await arrived
    await expect(page.getByRole("heading", { name: entry })).toBeVisible()
    await transitionsSettled(page)
    await expect(page.locator(READY.secret)).toHaveCount(0)
    const heldHeight = await height()
    // Where the header's labels stand, from the text's own box: the skeleton is sized
    // from the inventory's read, so the rows land without moving a column, and only they
    // fade in.
    const headerLabels = () =>
      versionsCard.locator("thead th").evaluateAll((heads) =>
        heads.map((head) => {
          const text = document.createRange()
          text.selectNodeContents(head)
          return text.getBoundingClientRect().left
        })
      )
    const heldLabels = await headerLabels()
    release()
    await onward
    await page.unroute(isDetail)
    await landed()

    expect(Math.abs((await height()) - heldHeight)).toBeLessThanOrEqual(
      CARD_HEIGHT_TOLERANCE_PX
    )
    const landedLabels = await headerLabels()
    expect(landedLabels).toHaveLength(heldLabels.length)
    for (const [index, x] of landedLabels.entries())
      expect(
        Math.abs(x - heldLabels[index]),
        `header label ${index}`
      ).toBeLessThanOrEqual(HEADER_LABEL_TOLERANCE_PX)
    const log = await entryLog(page)
    expect(log.drawn).toBeGreaterThan(0)
    expect(log.withoutHistory, "frames without the history card").toBe(0)
    await test.info().attach("layout-shift", {
      body: JSON.stringify({ shift: log.shift }),
      contentType: "application/json",
    })
    expect(log.shift).toBeLessThanOrEqual(LAYOUT_SHIFT_GOOD_MAX)
    const contentMs = await roleMs(page, "--motion-content-in")
    expect(log.fades.map((fade) => fade.card)).toContain("버전")
    expect(
      log.fades.filter((fade) => fade.card === "버전" && fade.header),
      "a fade that takes the 버전 header with it"
    ).toEqual([])
    for (const fade of log.fades) expect(fade.duration).toBe(contentMs)

    // Back to the inventory, and in again: both are on show at once, with no fade, while
    // the detail is read again (it is read on every open).
    await page.evaluate(
      (key) => ((Reflect.get(window, key) as EntryLog).fades = []),
      ENTRY_KEY
    )
    await goBack(page)
    await expect(page.locator(READY.inventory)).toBeVisible()
    await transitionsSettled(page)
    const reread = page.waitForRequest(
      (request) =>
        new URL(request.url()).pathname === `${SECRETS_PATH}/${entry}`
    )
    await link.click()
    await reread
    await landed()
    expect((await entryLog(page)).fades, "a cached re-entry").toEqual([])
  })

  test("a pressed button shrinks to 0.96, and stays its size under reduced motion", async ({
    page,
    lane,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    // 표로 보기 reads nothing from the vault: pressing it only opens the chart's table.
    const button = page
      .getByTestId("activity-chart")
      .getByRole("button", { name: "표로 보기" })
    await expect(button).toBeVisible()
    const box = (await button.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    // The button's scale once its transitions are over, each axis as a number.
    const settledScale = async () => {
      await expect
        .poll(() =>
          button.evaluate((element) =>
            element
              .getAnimations()
              .every((animation) => animation.playState !== "running")
          )
        )
        .toBe(true)
      return button.evaluate((element) => getComputedStyle(element).scale)
    }
    const axes = (scale: string) =>
      scale === "none" ? [1] : scale.split(" ").map(Number)

    await page.mouse.down()
    expect(new Set(axes(await settledScale())), "pressed").toEqual(
      new Set([0.96])
    )
    await page.mouse.up()

    await page.emulateMedia({ reducedMotion: "reduce" })
    await page.mouse.down()
    expect(
      new Set(axes(await settledScale())),
      "pressed under reduced motion"
    ).toEqual(new Set([1]))
    await page.mouse.up()
  })

  test("the overview's chart held while another period reads fades its line, its area and its dots alike, in the chart's colour", async ({
    page,
    lane,
  }) => {
    // Reduced motion: each mark's opacity is read at rest, not part-way through a fade.
    await page.emulateMedia({ reducedMotion: "reduce" })
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    const chart = page.getByTestId("activity-chart")
    await expect(chart.locator('[data-segment="reads-end"]')).toBeVisible()
    const held = await holdReads(
      page,
      (url) => url.pathname === AUDIT_BUCKETS_PATH
    )
    await page
      .getByRole("group", { name: "기간" })
      .getByRole("button", { name: "24시간", exact: true })
      .click()
    await expect(page.getByTestId("activity-stale")).toHaveText(
      STALE_STATUS_TEXT
    )
    const looks = await chart.evaluate((root) => {
      const style = (selector: string) =>
        getComputedStyle(root.querySelector(selector)!)
      return {
        fade: Number(
          getComputedStyle(document.documentElement)
            .getPropertyValue("--motion-stale-mark-opacity")
            .trim()
        ),
        dot: style('[data-segment="reads-end"]').backgroundColor,
        dotOpacity: Number(style('[data-segment="reads-end"]').opacity),
        line: style('[data-line="reads"]').stroke,
        area: style('[data-area="reads"]').fill,
        plotOpacity: Number(style('[data-plot="reads"]').opacity),
      }
    })
    // A fade at all, so equal opacities below are not 1 = 1.
    expect(looks.fade).toBeLessThan(1)
    expect([looks.line, looks.area], "the line and the area").toEqual([
      looks.dot,
      looks.dot,
    ])
    expect([looks.plotOpacity, looks.dotOpacity], "their opacity").toEqual([
      looks.fade,
      looks.fade,
    ])
    await held.release()
    await expect(chart).not.toHaveAttribute("aria-busy")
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

  test("under reduced motion nothing runs in any frame: an overview period change, a route change, a group toggle, a skeleton's release, a held 새로고침, dialogs, a toast after a write and an audit condition change", async ({
    page,
    lane,
  }) => {
    const group = uniqueGroup("wmah-motion-still")
    const target = pathIn(group, "FIRST")
    const bob = await apiSignIn(lane.keyedUrl, "bob")
    // The newer version written inactive: offered as 활성화, not as a rollback.
    await apiWrite(bob, target, uniqueValue("still"), true)
    const pending = await apiWrite(bob, target, uniqueValue("still"), false)
    await apiWrite(bob, pathIn(group, "SECOND"), uniqueValue("still"), true)
    await bob.context.dispose()
    const isDetail = (url: URL) => url.pathname === `${SECRETS_PATH}/${target}`
    await page.emulateMedia({ reducedMotion: "reduce" })
    await watchStillness(page)
    await signIn(page, lane.keyedUrl, "alice", "#/overview")
    await expect(page.locator(READY.overview)).toBeVisible()
    await transitionsSettled(page)

    // The chart's last period stays, marked, while another one is read: held here.
    await stillPhase(page, "overview period change")
    const counts = await holdReads(
      page,
      (url) => url.pathname === AUDIT_BUCKETS_PATH
    )
    await page
      .getByRole("group", { name: "기간" })
      .getByRole("button", { name: "24시간", exact: true })
      .click()
    await expect(page.getByTestId("activity-stale")).toHaveText(
      STALE_STATUS_TEXT
    )
    await sampleHeld(page, "overview period change")
    await counts.release()
    await expect(page.getByTestId("activity-chart")).not.toHaveAttribute(
      "aria-busy"
    )

    await stillPhase(page, "route change")
    await menuLink(page, "인벤토리").click()
    await expect(page.locator(READY.inventoryDrawn).first()).toBeVisible()
    await transitionsSettled(page)

    await stillPhase(page, "group toggle")
    const toggle = page.locator(`tr[data-group="${group.key}"] button`)
    const link = page.locator(`tr[data-path="${target}"] a`)
    await toggle.click()
    await expect(link).toBeVisible()
    await toggle.click()
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await toggle.click()
    await expect(link).toBeVisible()

    await stillPhase(page, "skeleton release")
    let detail = await holdReads(page, isDetail)
    await link.click()
    await expect(page.getByRole("heading", { name: target })).toBeVisible()
    await expect.poll(() => detail.held()).toBeGreaterThan(0)
    await expect(
      page.locator('main [data-slot="skeleton"]').first()
    ).toBeAttached()
    await sampleHeld(page, "skeleton release")
    await detail.release()
    await expect(page.locator(READY.secret).first()).toBeVisible()
    await transitionsSettled(page)

    // The page's other reads done, so the one spinner is the held 새로고침's.
    await expect(page.locator('main [data-slot="spinner"]')).toHaveCount(0)
    await stillPhase(page, "held 새로고침")
    detail = await holdReads(page, isDetail)
    await page.getByRole("button", { name: "새로고침" }).first().click()
    await expect(page.locator('main [data-slot="spinner"]')).toHaveCount(1)
    await sampleHeld(page, "held 새로고침")
    await detail.release()
    await expect(page.locator('main [data-slot="spinner"]')).toHaveCount(0)

    await stillPhase(page, "dialogs")
    const palette = page.getByRole("dialog", { name: "경로 검색" })
    await page.keyboard.press("Control+K")
    await expect(palette).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(palette).toBeHidden()
    await page
      .getByRole("button", { name: `활성화 · ${pending.version}` })
      .click()
    const confirm = page.getByRole("alertdialog", { name: "버전 활성화" })
    await expect(confirm).toBeVisible()

    await stillPhase(page, "toast after a write")
    await confirm
      .getByRole("button", { name: `${pending.version} 활성화` })
      .click()
    await expect(confirm).toBeHidden()
    await expect(page.locator('[data-slot="toast"]').first()).toBeVisible()
    await expect(
      page.locator(`tr[data-version="${pending.version}"]`)
    ).toHaveAttribute("data-active", "true")

    await stillPhase(page, "audit condition change")
    await setHash(page, "#/audit")
    await expect(page.locator(READY.audit)).toBeVisible()
    await transitionsSettled(page)
    const audit = await holdReads(
      page,
      (url) =>
        url.pathname === AUDIT_PATH || url.pathname === AUDIT_BUCKETS_PATH
    )
    await page
      .getByRole("group", { name: "기간" })
      .getByRole("button", { name: "7일", exact: true })
      .click()
    await expect(page.getByTestId("audit-stale")).toHaveText(STALE_STATUS_TEXT)
    await sampleHeld(page, "audit condition change")
    await audit.release()
    await expect(page.locator(READY.audit)).toBeVisible()

    const log = await stillLog(page)
    for (const phase of [
      "overview period change",
      "route change",
      "group toggle",
      "skeleton release",
      "held 새로고침",
      "dialogs",
      "toast after a write",
      "audit condition change",
    ])
      expect(log.samples[phase] ?? 0, phase).toBeGreaterThan(0)
    expect(log.running).toEqual([])
  })
})
