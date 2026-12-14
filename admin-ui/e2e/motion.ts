// The browser side of the motion specs: every view transition the app starts, recorded from
// inside the page and timed with performance.now() in the task of each step — the action,
// the startViewTransition call, and the `ready` and `finished` callbacks. Nothing here waits
// on requestAnimationFrame: in the headless shell frames arrive on time when the page is
// idle and late under paint load, so a frame clock would time the load, not the transition.

import type { Locator, Page } from "@playwright/test"

import {
  MOTION_RANGES_MS,
  ROUTE_PENDING_ATTR,
  SENSITIVE_ATTR,
} from "../src/lib/constants.ts"

// A route change animates for at most the top of its decided range.
export const ROUTE_TRANSITION_MAX_MS = Math.max(
  MOTION_RANGES_MS["--motion-route-exit"][1],
  MOTION_RANGES_MS["--motion-route-enter"][1]
)

export type RunningAnimation = {
  // The pseudo-element it runs on (a view-transition part), or null for an element.
  pseudo: string | null
  // A CSS animation or transition (the stylesheet's), or a script one (React's own).
  css: boolean
  duration: number
}

export type TransitionRecord = {
  // performance.now() of the last action before the call, or null if none was recorded.
  actionAt: number | null
  calledAt: number
  readyAt: number | null
  finishedAt: number | null
  // At the call, while the old screen is still in the DOM.
  pendingAtCall: boolean
  sensitiveAtCall: string[]
  // The screen being left (main's last child) at the call: its box against the window and
  // its computed clip-path.
  leavingAtCall: {
    top: number
    bottom: number
    height: number
    windowHeight: number
    clipPath: string
  } | null
  // Every animation on a view-transition part when the transition is ready.
  parts: RunningAnimation[]
  // Every running animation or transition with a duration, at the call, at ready and when
  // finished.
  running: RunningAnimation[]
}

export type MotionLog = {
  actions: number[]
  transitions: TransitionRecord[]
}

const LOG_KEY = "__e2eMotion"

/** Records every view transition and every click from the next document on. */
export async function recordMotion(page: Page) {
  await page.addInitScript(
    ({ key, pendingAttr, sensitiveAttr }) => {
      const log: MotionLog = { actions: [], transitions: [] }
      Reflect.set(window, key, log)
      // A click is timed in the task that dispatches it, before the link navigates.
      window.addEventListener(
        "click",
        () => log.actions.push(performance.now()),
        { capture: true }
      )
      const animations = () =>
        document.documentElement
          .getAnimations({ subtree: true })
          .map((animation) => {
            const effect = animation.effect as KeyframeEffect | null
            return {
              animation,
              pseudo: effect?.pseudoElement ?? null,
              css:
                animation instanceof CSSAnimation ||
                animation instanceof CSSTransition,
              duration: Number(effect?.getTiming().duration ?? 0),
            }
          })
      const running = () =>
        animations()
          .filter(
            ({ animation, duration }) =>
              animation.playState === "running" && duration > 0
          )
          .map(({ pseudo, css, duration }) => ({ pseudo, css, duration }))
      const original = Document.prototype.startViewTransition
      Document.prototype.startViewTransition = function (
        this: Document,
        ...args: Parameters<Document["startViewTransition"]>
      ) {
        const record: TransitionRecord = {
          actionAt: log.actions.at(-1) ?? null,
          calledAt: performance.now(),
          readyAt: null,
          finishedAt: null,
          pendingAtCall: document.documentElement.hasAttribute(pendingAttr),
          sensitiveAtCall: [
            ...document.querySelectorAll(`[${sensitiveAttr}]`),
          ].map((node) => getComputedStyle(node).visibility),
          leavingAtCall: (() => {
            const leaving = document.querySelector("main")?.lastElementChild
            if (!leaving) return null
            const box = leaving.getBoundingClientRect()
            return {
              top: box.top,
              bottom: box.bottom,
              height: box.height,
              windowHeight: window.innerHeight,
              clipPath: getComputedStyle(leaving).clipPath,
            }
          })(),
          parts: [],
          running: running(),
        }
        log.transitions.push(record)
        const transition = original.apply(this, args)
        transition.ready.then(
          () => {
            record.readyAt = performance.now()
            record.parts = animations()
              .filter(({ pseudo }) => pseudo?.startsWith("::view-transition"))
              .map(({ pseudo, css, duration }) => ({ pseudo, css, duration }))
            record.running.push(...running())
          },
          () => undefined
        )
        transition.finished.then(
          () => {
            record.finishedAt = performance.now()
            record.running.push(...running())
          },
          () => undefined
        )
        return transition
      }
    },
    {
      key: LOG_KEY,
      pendingAttr: ROUTE_PENDING_ATTR,
      sensitiveAttr: SENSITIVE_ATTR,
    }
  )
}

export async function motionLog(page: Page): Promise<MotionLog> {
  return await page.evaluate(
    (key) => Reflect.get(window, key) as MotionLog,
    LOG_KEY
  )
}

/** Sets the hash in place, recording the action in the same task. */
export async function setHash(page: Page, hash: string) {
  await page.evaluate(
    ({ key, next }) => {
      ;(Reflect.get(window, key) as MotionLog).actions.push(performance.now())
      window.location.hash = next
    },
    { key: LOG_KEY, next: hash }
  )
}

/** Goes Back in place, recording the action in the same task. */
export async function goBack(page: Page) {
  await page.evaluate((key) => {
    ;(Reflect.get(window, key) as MotionLog).actions.push(performance.now())
    window.history.back()
  }, LOG_KEY)
}

/** Waits until every view transition started so far has finished. */
export async function transitionsSettled(page: Page) {
  await page.waitForFunction(
    (key) =>
      (Reflect.get(window, key) as MotionLog).transitions.every(
        (record) => record.finishedAt !== null
      ),
    LOG_KEY
  )
}

/** A motion role's computed value on <html>, in ms. */
export async function roleMs(page: Page, role: string): Promise<number> {
  const value = await page.evaluate(
    (name) =>
      getComputedStyle(document.documentElement).getPropertyValue(name).trim(),
    role
  )
  const time = value.match(/^(\d*\.?\d+)(ms|s)$/)
  if (time === null) throw new Error(`${role} is not a time: "${value}"`)
  return Number(time[1]) * (time[2] === "s" ? 1000 : 1)
}

/**
 * Holds every animation's clock still — the document timeline's playback rate set to 0
 * through CDP — so a transition the next action starts waits at its start until a test
 * seeks it, however late the test's next step reaches the page. Call what it returns to let
 * time run again.
 */
export async function freezeAnimations(
  page: Page
): Promise<() => Promise<void>> {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("Animation.enable")
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 0 })
  return async () => {
    await cdp.send("Animation.setPlaybackRate", { playbackRate: 1 })
    await cdp.detach()
  }
}

export type Transition = { property: string; duration: number }

/** Every CSS transition on or under the elements `locator` matches. */
export async function transitionsOf(locator: Locator): Promise<Transition[]> {
  return await locator.evaluateAll((elements) =>
    elements
      .flatMap((element) => element.getAnimations({ subtree: true }))
      .filter((animation) => animation instanceof CSSTransition)
      .map((animation) => ({
        property: (animation as CSSTransition).transitionProperty,
        duration: Number(animation.effect?.getTiming().duration ?? 0),
      }))
  )
}

/**
 * Pauses every animation on or under the elements `locator` matches and moves it to
 * `fraction` of its duration; returns how many it moved.
 */
export async function seekTransitions(
  locator: Locator,
  fraction: number
): Promise<number> {
  return await locator.evaluateAll((elements, at) => {
    const animations = elements.flatMap((element) =>
      element.getAnimations({ subtree: true })
    )
    for (const animation of animations) {
      animation.pause()
      animation.currentTime =
        Number(animation.effect?.getTiming().duration ?? 0) * at
    }
    return animations.length
  }, fraction)
}

/** Finishes every animation on or under the elements `locator` matches. */
export async function finishTransitions(locator: Locator) {
  await locator.evaluateAll((elements) => {
    for (const element of elements)
      for (const animation of element.getAnimations({ subtree: true }))
        animation.finish()
  })
}
