// Hash routes. The backend serves the build as static files, which answers a deep path
// such as /vault-admin/secrets/... with a 404 — so the route lives after the `#`.
// A route names a screen and, at most, a secret's path or the window 감사 opens on;
// never a value or a reason.
//
// `#/audit?since=…&until=…&action=…` is how the overview's 최근 24시간 links open 감사: on
// that exact window, as 직접 지정, with that action. The hash records how the screen was
// opened: changing the window or the conditions there re-searches in place and leaves the
// hash as it is, so a reload or Back returns to the linked window, and the 감사 menu
// (`#/audit`) opens the default 24 hours.

import { useSyncExternalStore } from "react"

import { isOffsetInstant, isoToLocalInput, localInputToIso } from "@/lib/api"

export type SecretRef = { env: string; service: string; secretName: string }

/** The window and action a link opens 감사 on: `[since, until)` sent as given; "" = no
 * action. */
export type AuditLink = { since: string; until: string; action: string }

export type Route =
  | { name: "overview" }
  | { name: "inventory" }
  | { name: "audit"; link?: AuditLink }
  | { name: "secret"; secret: SecretRef }
  | { name: "write"; secret: SecretRef | null }

function secretFrom(segments: string[]): SecretRef | null {
  if (segments.length !== 3 || segments.some((segment) => segment === ""))
    return null
  try {
    const [env, service, secretName] = segments.map(decodeURIComponent)
    return { env, service, secretName }
  } catch (error) {
    // A malformed escape (`%E0%A4%A`) names no path either: refused like a partial one,
    // rather than thrown out of render, which left the whole app blank (kv#73).
    if (!(error instanceof URIError)) throw error
    return null
  }
}

// What follows a bound's date and time: an optional fraction, then the offset.
const FRACTION_AND_OFFSET = /(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

/** A bound 직접 지정 can hold exactly: an instant with an offset whose date and time are
 * real ones (V8 reads `2026-02-30` as 2 March, which the backend refuses), and which the
 * KST round trip 새로고침 makes — isoToLocalInput, then localInputToIso — gives back: a
 * whole second, in a KST year of four digits. */
function linkBoundMs(value: string): number | null {
  if (!isOffsetInstant(value)) return null
  const spelled = value.replace(FRACTION_AND_OFFSET, "")
  const spelledAsUtc = Date.parse(`${spelled}Z`)
  if (
    Number.isNaN(spelledAsUtc) ||
    !new Date(spelledAsUtc).toISOString().startsWith(spelled)
  )
    return null
  const epochMs = Date.parse(value)
  try {
    const reread = Date.parse(localInputToIso(isoToLocalInput(value)))
    return reread === epochMs ? epochMs : null
  } catch (error) {
    // localInputToIso refuses with a RangeError; anything else is a bug, not a link.
    if (!(error instanceof RangeError)) throw error
    return null
  }
}

/** Both bounds, in order, or no link at all: anything else opens the default window.
 * Other parameters are ignored. */
function auditLinkFrom(query: string): AuditLink | null {
  const params = new URLSearchParams(query)
  const since = params.get("since") ?? ""
  const until = params.get("until") ?? ""
  const sinceMs = linkBoundMs(since)
  const untilMs = linkBoundMs(until)
  if (sinceMs === null || untilMs === null || sinceMs >= untilMs) return null
  return { since, until, action: params.get("action") ?? "" }
}

export function parseRoute(hash: string): Route {
  const body = hash.replace(/^#\/?/, "")
  // `path?query`: path segments are percent-encoded, so the first `?` starts the query.
  const queryAt = body.includes("?") ? body.indexOf("?") : body.length
  const [head, ...rest] = body.slice(0, queryAt).split("/")
  switch (head) {
    case "inventory":
      return { name: "inventory" }
    case "audit": {
      const link = auditLinkFrom(body.slice(queryAt + 1))
      return link ? { name: "audit", link } : { name: "audit" }
    }
    case "secrets": {
      const secret = secretFrom(rest)
      return secret ? { name: "secret", secret } : { name: "inventory" }
    }
    case "write":
      return { name: "write", secret: rest.length ? secretFrom(rest) : null }
    default:
      return { name: "overview" }
  }
}

function secretSegments(secret: SecretRef): string {
  return [secret.env, secret.service, secret.secretName]
    .map(encodeURIComponent)
    .join("/")
}

export function routeHref(route: Route): string {
  switch (route.name) {
    case "overview":
      return "#/overview"
    case "inventory":
      return "#/inventory"
    case "audit": {
      if (route.link === undefined) return "#/audit"
      const { since, until, action } = route.link
      const params = new URLSearchParams({ since, until })
      if (action) params.set("action", action)
      return `#/audit?${params}`
    }
    case "secret":
      return `#/secrets/${secretSegments(route.secret)}`
    case "write":
      return route.secret
        ? `#/write/${secretSegments(route.secret)}`
        : "#/write"
  }
}

/** How wide the main column may grow on a route's screen. */
export type MainWidth = "default" | "wide"

/** The menu's three places are wide: the overview's dashboard, the inventory's table, which
 * needs more than the default column holds (#126), and the audit screen's, whose paths,
 * prefixes and version IDs run long (#135). Moving between them keeps the column's width.
 * A secret's pages and the write form, read and filled in from top to bottom, keep the
 * default. */
const WIDE_SCREENS: ReadonlySet<Route["name"]> = new Set([
  "overview",
  "inventory",
  "audit",
])

export function mainWidthFor(route: Route): MainWidth {
  return WIDE_SCREENS.has(route.name) ? "wide" : "default"
}

export function secretRefFromPath(path: string): SecretRef {
  const [env, service, secretName] = path.split("/", 3)
  return { env, service, secretName }
}

export function navigate(route: Route): void {
  window.location.hash = routeHref(route)
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange)
  return () => window.removeEventListener("hashchange", onChange)
}

export function useHash(): string {
  return useSyncExternalStore(subscribe, () => window.location.hash)
}
