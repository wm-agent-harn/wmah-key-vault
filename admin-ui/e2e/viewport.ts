import type { Page } from "@playwright/test"

import { expect } from "./fixtures.ts"

// Desktop, the sidebar's breakpoint side of a tablet, and a phone.
export const WIDTHS = [1280, 720, 400] as const
export const HEIGHT = 800

/**
 * Nothing is wider than its place: the page fits the window, and no card cuts its content
 * off — a card hides what does not fit, so the page alone would still look narrow enough.
 * A wide table scrolls inside its own region, so it widens neither.
 */
export async function expectPageFits(page: Page, scope: string) {
  const { scrollWidth, innerWidth, cut } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    cut: [...document.querySelectorAll('[data-slot="card"]')]
      .filter((card) => card.scrollWidth > card.clientWidth)
      .map(
        (card) =>
          `${card.scrollWidth} px in ${card.clientWidth}: ${card.textContent?.slice(0, 40)}`
      ),
  }))
  expect(scrollWidth, scope).toBeLessThanOrEqual(innerWidth)
  expect(cut, `${scope}: cards cut off`).toEqual([])
}
