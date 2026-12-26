import { describe, expect, it } from "vitest"

import {
  mainWidthFor,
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
      name: "audit",
      link: {
        since: "2026-12-07T01:02:03Z",
        until: "2026-12-08T01:02:03Z",
        action: "permission_denied",
      },
    },
    {
      name: "audit",
      link: {
        since: "2026-12-07T10:02:03+09:00",
        until: "2026-12-08T10:02:03+09:00",
        action: "",
      },
    },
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

  it.each(routes)(
    "widens the main column on the menu's places: the overview, the inventory and the audit screen: %j",
    (route) => {
      expect(mainWidthFor(route)).toBe(
        ["overview", "inventory", "audit"].includes(route.name)
          ? "wide"
          : "default"
      )
    }
  )

  it("keeps the default width on a secret and its new version, inside the inventory", () => {
    const secret = { env: "dev", service: "wmah-demo", secretName: "API_TOKEN" }
    expect(mainWidthFor({ name: "secret", secret })).toBe("default")
    expect(mainWidthFor({ name: "write", secret })).toBe("default")
    expect(mainWidthFor({ name: "inventory" })).toBe("wide")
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

  describe("감사 links", () => {
    const SINCE = "2026-12-07T01:02:03Z"
    const UNTIL = "2026-12-08T01:02:03Z"
    const link = (params: Record<string, string>) =>
      `#/audit?${new URLSearchParams(params)}`

    it("keep both bounds exactly as given, and the action", () => {
      expect(
        parseRoute(
          link({ since: SINCE, until: UNTIL, action: "decrypt_failure" })
        )
      ).toEqual({
        name: "audit",
        link: { since: SINCE, until: UNTIL, action: "decrypt_failure" },
      })
    })

    it("ignore a parameter they do not know", () => {
      expect(
        parseRoute(
          link({ since: SINCE, until: UNTIL, action: "read_access", x: "1" })
        )
      ).toEqual({
        name: "audit",
        link: { since: SINCE, until: UNTIL, action: "read_access" },
      })
    })

    it.each([
      ["no window at all", "#/audit"],
      ["an empty query", "#/audit?"],
      ["only the action", link({ action: "permission_denied" })],
      ["only since", link({ since: SINCE })],
      ["only until", link({ until: UNTIL })],
      ["since not a date", link({ since: "x", until: UNTIL })],
      [
        "since without an offset",
        link({ since: "2026-12-07T01:02:03", until: UNTIL }),
      ],
      ["until a bare date", link({ since: SINCE, until: "2026-12-08" })],
      [
        "since off a whole second",
        link({ since: "2026-12-07T01:02:03.500Z", until: UNTIL }),
      ],
      [
        "until off a whole second",
        link({ since: SINCE, until: "2026-12-08T01:02:03.001Z" }),
      ],
      ["the bounds swapped", link({ since: UNTIL, until: SINCE })],
      ["an empty window", link({ since: SINCE, until: SINCE })],
      [
        "the same instant in another offset",
        link({ since: SINCE, until: "2026-12-07T10:02:03+09:00" }),
      ],
      [
        "a raw + read as a space",
        `#/audit?since=2026-12-07T10:02:03+09:00&until=${UNTIL}`,
      ],
      // 새로고침 reads the bounds back through 직접 지정's KST inputs, which hold neither a
      // year past 9999 nor a day the month does not have (V8 reads 30 February as 2 March).
      [
        "until in the year 10000",
        link({ since: SINCE, until: "+010000-01-01T00:00:00Z" }),
      ],
      [
        "until in the year 10000 on the KST clock",
        link({ since: SINCE, until: "9999-12-31T15:00:00Z" }),
      ],
      [
        "since on a day the month does not have",
        link({ since: "2026-02-30T00:00:00Z", until: UNTIL }),
      ],
      [
        "since at hour 24",
        link({ since: "2026-12-06T24:00:00Z", until: UNTIL }),
      ],
    ])("open the default window for %s", (_case, hash) => {
      expect(parseRoute(hash)).toEqual({ name: "audit" })
    })

    it("are built for the plain menu entry without a query", () => {
      expect(routeHref({ name: "audit" })).toBe("#/audit")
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
