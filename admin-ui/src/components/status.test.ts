import { describe, expect, it } from "vitest"

import { KINDS, type StatusKind } from "@/components/status"

describe("status kinds", () => {
  const kinds = Object.keys(KINDS) as StatusKind[]
  const glyph = (kind: StatusKind) => ({
    icon: KINDS[kind].icon,
    filled: KINDS[kind].filled ?? false,
  })

  it("give every kind its own glyph, except ok, which is active's check", () => {
    expect(glyph("ok")).toEqual(glyph("active"))
    const others = kinds.filter((kind) => kind !== "ok")
    const icons = others.map((kind) => KINDS[kind].icon)
    expect(new Set(icons).size).toBe(others.length)
  })

  it("shows a path with no active version in grey, not red", () => {
    expect(KINDS.off.tone).toBe("text-muted-foreground")
  })
})
