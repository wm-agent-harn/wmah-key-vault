import { describe, expect, it } from "vitest"

import {
  parseRoute,
  routeHref,
  secretRefFromPath,
  type Route,
} from "@/lib/route"

describe("routes", () => {
  const routes: Route[] = [
    { name: "overview" },
    { name: "inventory" },
    { name: "audit" },
    {
      name: "secret",
      secret: { env: "dev", service: "wmah-demo", secretName: "API_TOKEN" },
    },
    {
      name: "secret",
      secret: { env: "dev", service: "a b", secretName: "x#y?z" },
    },
    { name: "write", secret: null },
    {
      name: "write",
      secret: { env: "prod", service: "wmah-vault-admin", secretName: "OPS" },
    },
  ]

  it.each(routes)("round-trips %j", (route) => {
    expect(parseRoute(routeHref(route))).toEqual(route)
  })

  it("falls back to the overview for an unknown or empty hash", () => {
    expect(parseRoute("")).toEqual({ name: "overview" })
    expect(parseRoute("#/nothing-here")).toEqual({ name: "overview" })
  })

  it("does not accept a partial secret path", () => {
    expect(parseRoute("#/secrets/dev/only-two")).toEqual({ name: "inventory" })
  })

  it("does not accept a secret path with a malformed escape, and does not throw", () => {
    expect(parseRoute("#/secrets/%E0%A4%A/svc/NAME")).toEqual({
      name: "inventory",
    })
    expect(parseRoute("#/write/dev/%/NAME")).toEqual({
      name: "write",
      secret: null,
    })
  })

  it("splits a vault path into its three parts", () => {
    expect(secretRefFromPath("dev/svc/NAME")).toEqual({
      env: "dev",
      service: "svc",
      secretName: "NAME",
    })
  })
})
