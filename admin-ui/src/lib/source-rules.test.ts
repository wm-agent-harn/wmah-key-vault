import { describe, expect, it } from "vitest"

// Rules about the UI's source text, checked on the text itself. Read through Vite (the app
// typechecks against `vite/client` only, so no `node:fs`); this file is left out because it
// holds the forbidden strings as literals.
const SOURCES = import.meta.glob(
  ["/src/**/*.{ts,tsx}", "!/src/lib/source-rules.test.ts"],
  { query: "?raw", import: "default", eager: true }
)

// Red is for real risk only. Every `destructive` in a screen or component (the shadcn
// primitives in components/ui/ define the variant; they do not choose it), one entry per
// occurrence. A new one fails until it is listed here with its reason.
const DESTRUCTIVE_ALLOWED: { file: string; reason: string }[] = [
  {
    file: "/src/components/status.tsx",
    reason: "risk Status — the one red status mark",
  },
  {
    file: "/src/components/error-alert.tsx",
    reason: "ErrorAlert — a request the backend refused",
  },
  {
    file: "/src/components/error-alert.tsx",
    reason: "ErrorAlert — a request that failed in the browser",
  },
  {
    file: "/src/components/activate-dialog.tsx",
    reason:
      "danger dialog — switching the app's own secret, applied at restart",
  },
  {
    file: "/src/components/deactivate-dialog.tsx",
    reason: "danger dialog — switching a path off fails the jobs that read it",
  },
  {
    file: "/src/views/write.tsx",
    reason: "own-secret write alert — written, restart required",
  },
  {
    file: "/src/views/write.tsx",
    reason: "own-secret write alert — before the write",
  },
  // Deferred to #106 (P3), which rewrites the overview as the ledger and removes these.
  {
    file: "/src/views/overview.tsx",
    reason: "P3: keyless (24h) figure ring",
  },
  {
    file: "/src/views/overview.tsx",
    reason: "P3: keyless (24h) figure text",
  },
  {
    file: "/src/views/overview.tsx",
    reason: "P3: master-key source badge (#104 review #5)",
  },
  {
    file: "/src/views/overview.tsx",
    reason: "P3: own-secret writes card ring (#104 review #5)",
  },
  {
    file: "/src/views/overview.tsx",
    reason: "P3: own-secret writes card icon",
  },
  {
    file: "/src/views/overview.tsx",
    reason: "P3: own-secret writes count badge (#104 review #5)",
  },
  {
    file: "/src/views/overview.tsx",
    reason: "P3: own-secret writes row tint (#104 review #5)",
  },
  {
    file: "/src/views/overview.tsx",
    reason: "P3: master key opt-in alert (becomes warning, A14)",
  },
]

// Times on screen are absolute (마지막 읽음 HH:MM:SS); nothing ages a time in words.
const RELATIVE_TIME = ["RelativeTimeFormat", "방금", "분 전", "시간 전", " ago"]

function count(text: string, needle: string): number {
  return text.split(needle).length - 1
}

describe("source rules", () => {
  it("reads the sources", () => {
    expect(Object.keys(SOURCES)).toContain("/src/components/app-shell.tsx")
    expect(Object.keys(SOURCES)).toContain("/src/lib/api.ts")
  })

  it("uses red only where the allowlist says why", () => {
    const found: Record<string, number> = {}
    for (const [file, text] of Object.entries(SOURCES)) {
      if (!file.endsWith(".tsx") || file.startsWith("/src/components/ui/"))
        continue
      const occurrences = count(text, "destructive")
      if (occurrences > 0) found[file] = occurrences
    }
    const allowed: Record<string, number> = {}
    for (const { file } of DESTRUCTIVE_ALLOWED) {
      allowed[file] = (allowed[file] ?? 0) + 1
    }
    expect(found).toEqual(allowed)
  })

  it("never words a time relative to now", () => {
    const hits = Object.entries(SOURCES).flatMap(([file, text]) =>
      RELATIVE_TIME.filter((needle) => text.includes(needle)).map(
        (needle) => `${file}: ${needle}`
      )
    )
    expect(hits).toEqual([])
  })

  it("colours the key banner from the refusal, not a literal", () => {
    const shell = SOURCES["/src/components/app-shell.tsx"]
    const tag = shell.match(/<\w+\b[^<>]*data-testid="key-banner"[^<>]*>/)
    expect(tag, "the key-banner element").not.toBeNull()
    expect(tag?.[0]).toContain("variant={keyBanner.variant}")
    expect(tag?.[0]).not.toMatch(/variant="/)
  })
})
