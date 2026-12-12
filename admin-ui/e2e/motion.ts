// The browser side of the motion specs: every view transition the app starts, recorded from
// inside the page and timed with performance.now() in the task of each step — the action,
// the startViewTransition call, and the `ready` and `finished` callbacks. Nothing here waits
// on requestAnimationFrame: in the headless shell frames arrive on time when the page is
// idle and late under paint load, so a frame clock would time the load, not the transition.

import type { Page } from "@playwright/test"

import {
  MOTION_RANGES_MS,
  ROUTE_PENDING_ATTR,
  SENSITIVE_ATTR,
} from "../src/lib/constants.ts"

// AC6 (#30): a route change animates for at most the top of its decided range.
export const ROUTE_TRANSITION_MAX_MS = Math.max(
  MOTION_RANGES_MS["--motion-route-exit"][1],
  MOTION_RANGES_MS["--motion-route-enter"][1]
)
// RAIL's response budget, from the action to the transition's first frame (`ready`):
// https://web.dev/articles/rail — held by the median of ROUTE_START_SAMPLES per route.
export const ROUTE_START_BUDGET_MS = 100
// Samples per route change whose median is held to the budget: the statistic the plan's
// timing triggers and before/after table use (plan §2 E5, E6 and §9: median of 5), so one
// late frame on a loaded host does not decide a check about the app.
export const ROUTE_START_SAMPLES = 5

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

/** Waits until nothing on the page animates: no transition part, and no spinner — the
 * 새로고침 spin runs while a read is in flight (page-header.tsx) — so a sample starts
 * from a screen that has finished reading, as the before/after measurement does. */
export async function screenSettled(page: Page) {
  await transitionsSettled(page)
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every((animation) => animation.playState !== "running")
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
