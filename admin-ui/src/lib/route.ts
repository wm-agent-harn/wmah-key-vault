// Hash routes. The backend serves the build as static files, which answers a deep path
// such as /vault-admin/secrets/... with a 404 — so the route lives after the `#`.
// A route names a screen and, at most, a secret's path; never a value or a reason.

import { useSyncExternalStore } from "react"

export type SecretRef = { env: string; service: string; secretName: string }

export type Route =
  | { name: "overview" }
  | { name: "inventory" }
  | { name: "audit" }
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

export function parseRoute(hash: string): Route {
  const [head, ...rest] = hash.replace(/^#\/?/, "").split("/")
  switch (head) {
    case "inventory":
      return { name: "inventory" }
    case "audit":
      return { name: "audit" }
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
    case "audit":
      return "#/audit"
    case "secret":
      return `#/secrets/${secretSegments(route.secret)}`
    case "write":
      return route.secret
        ? `#/write/${secretSegments(route.secret)}`
        : "#/write"
  }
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
