import ts from "typescript"
import { describe, expect, it } from "vitest"

import {
  CONTENT_ENTER_ATTR,
  INSTANT_ATTR,
  MOTION_RANGES_MS,
  ROUTE_PENDING_ATTR,
  SENSITIVE_ATTR,
  STALE_ATTR,
} from "@/lib/constants"

// Rules about the UI's source text, checked on the text itself. Read through Vite (the app
// typechecks against `vite/client` only, so no `node:fs`); this file is left out because it
// holds the forbidden strings as literals.
const SOURCES = import.meta.glob(
  ["/src/**/*.{ts,tsx}", "!/src/lib/source-rules.test.ts"],
  { query: "?raw", import: "default", eager: true }
)
// The one stylesheet, for the rules that tie it to the code.
const STYLES = import.meta.glob<string>("/src/index.css", {
  query: "?raw",
  import: "default",
  eager: true,
})
const INDEX_CSS = STYLES["/src/index.css"]

// Names whose use makes a render a transition: App.tsx alone uses them.
const TRANSITION_APIS = [
  "ViewTransition",
  "useDeferredValue",
  "startTransition",
  "useTransition",
]

/** `text` as a RegExp source that matches it literally. */
function literal(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// A duration written into a screen or a component instead of naming a motion role: a
// Tailwind duration or delay, or a time literal. components/ui/ (the shadcn primitives)
// keep their own.
const DURATION_LITERAL =
  /\b(?:duration|delay)-(?:\d|\[)|(?<![\w.])\d+(?:\.\d+)?m?s\b/g

/** The rule whose prelude is `prelude`: its body, with nested braces kept. */
function cssBlock(css: string, prelude: string): string | null {
  const start = css.indexOf(`${prelude} {`)
  if (start === -1) return null
  const open = css.indexOf("{", start)
  let depth = 0
  for (let at = open; at < css.length; at++) {
    if (css[at] === "{") depth++
    else if (css[at] === "}" && --depth === 0) return css.slice(open + 1, at)
  }
  return null
}

/** The custom properties `:root` declares, comments dropped. */
function rootProperties(css: string): Map<string, string> {
  const body = (cssBlock(css, ":root") ?? "").replace(/\/\*[\s\S]*?\*\//g, "")
  return new Map(
    [...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((match) => [
      match[1],
      match[2].trim(),
    ])
  )
}

/** A custom property's value in ms, following var() references; null when not a time. */
function durationMs(
  properties: Map<string, string>,
  name: string
): number | null {
  const value = properties.get(name)
  if (value === undefined) return null
  const reference = value.match(/^var\((--[\w-]+)\)$/)
  if (reference) return durationMs(properties, reference[1])
  const time = value.match(/^(\d+(?:\.\d+)?)(ms|s)$/)
  if (time === null) return null
  return Number(time[1]) * (time[2] === "s" ? 1000 : 1)
}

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
  {
    file: "/src/components/audit-histogram.tsx",
    reason:
      "failure segment (permission_denied, decrypt_failure) — also hatched and named in the legend",
  },
]

// The backgrounds a screen or component may name. A status is a Status mark, never a tint
// behind it: #104 removed the tints for contrast (PR #108: 4.38:1). So this is a list of what
// is allowed, not of the colours that are not: a tint in any colour, named or arbitrary,
// fails. Neutral surfaces of the theme, whole — an opacity is a tint of its own:
const SURFACES = [
  "bg-background",
  "bg-card",
  "bg-muted",
  "bg-popover",
  "bg-sidebar",
  "bg-sidebar-accent",
  "bg-transparent",
]
// ... and the filled marks, one entry per occurrence, as DESTRUCTIVE_ALLOWED.
const FILLS_ALLOWED: { file: string; fill: string; reason: string }[] = [
  {
    file: "/src/components/activity-chart.tsx",
    fill: "bg-chart-1",
    reason: "the reads line's key and its dots",
  },
  {
    file: "/src/components/activity-chart.tsx",
    fill: "bg-foreground",
    reason: "the mark of a bucket with a change — no error, so the ink",
  },
  {
    file: "/src/components/audit-histogram.tsx",
    fill: "bg-chart-1",
    reason: "success segment of a bar",
  },
  {
    file: "/src/components/audit-histogram.tsx",
    fill: "bg-destructive",
    reason: "failure segment of a bar — also hatched",
  },
  {
    file: "/src/components/audit-histogram.tsx",
    fill: "bg-foreground",
    reason: "the mark of a bucket with a change — no error, so the ink",
  },
  {
    file: "/src/components/version-timeline.tsx",
    fill: "bg-chart-1",
    reason: "a version's active segment",
  },
  {
    file: "/src/views/inventory.tsx",
    fill: "bg-chart-1",
    reason: "rotation-age bar, under the threshold",
  },
  {
    file: "/src/views/inventory.tsx",
    fill: "bg-warning",
    reason: "rotation-age bar past the threshold, with a Status beside it",
  },
  {
    file: "/src/views/overview.tsx",
    fill: "bg-chart-1",
    reason: "reads-by-provenance bar",
  },
]
// Tabular figures give every digit one width, so they line a column's numbers up: a table's
// cells alone have them, and any other number keeps the font's own figures. One entry per
// occurrence, as DESTRUCTIVE_ALLOWED; components/ui/table.tsx is the one primitive counted.
const TABULAR_ALLOWED: { file: string; reason: string }[] = [
  { file: "/src/components/ui/table.tsx", reason: "every table's cells" },
  {
    file: "/src/components/audit-table.tsx",
    reason: "the audit table's time column",
  },
  {
    file: "/src/views/inventory.tsx",
    reason: "the count columns (COUNT_CELL)",
  },
  { file: "/src/views/inventory.tsx", reason: "a row's rotation age" },
  {
    file: "/src/views/inventory.tsx",
    reason: "a row's 7일 활동 while it is read",
  },
  { file: "/src/views/inventory.tsx", reason: "a row's 7일 활동 totals" },
  { file: "/src/views/inventory.tsx", reason: "a row's version count" },
  {
    file: "/src/views/overview.tsx",
    reason: "the ledger's 감사 이벤트 row: its changes",
  },
  {
    file: "/src/views/overview.tsx",
    reason: "the ledger's 감사 이벤트 row: its accesses",
  },
]
// A background set without a utility: an inline style's key, an assignment, an arbitrary
// property (`[background-color:…]`). The two hatches are all there is.
const BACKGROUND_PROPERTY =
  /\bbackground(?:-?(?:color|image))?\b(?=["'\]]?\s*[:=,])/gi
const BACKGROUND_PROPERTIES_ALLOWED = [
  "/src/components/audit-histogram.tsx: backgroundImage",
  "/src/components/version-timeline.tsx: backgroundImage",
]

// Times on screen are absolute (마지막 읽음 HH:MM:SS); nothing ages a time in words.
const RELATIVE_TIME = ["RelativeTimeFormat", "방금", "분 전", "시간 전", " ago"]

// The screen names what an operator acts on, not how the vault and its audit are built:
// none of these words is on screen, case as written.
const IMPLEMENTATION_WORDS = [
  "감사 투영",
  "투영",
  "감사 스트림",
  "access 행",
  "복제",
  "keyset",
  "sink",
  "PostgreSQL",
  "opt-in",
  "credential",
  "lifecycle",
  "projection",
  "Redis",
]
// `${file}: ${word}` for a word the screen may still say, with why: none.
const IMPLEMENTATION_WORDS_ALLOWED: string[] = []
// The files whose text is the screen's: views, components (components/ui/ aside) and the
// lib modules that word a label, a status or an error.
const SCREEN_FILE =
  /^\/src\/(?:views\/[^/]+\.tsx|components\/[^/]+\.tsx|lib\/(?:api|ledger|audit-events|audit-range|format|constants)\.ts)$/
// The attributes whose value is shown or read out.
const SCREEN_ATTRIBUTES = new Set([
  "title",
  "aria-label",
  "placeholder",
  "alt",
  "aria-description",
  "aria-valuetext",
  "aria-roledescription",
  "label",
])
const HANGUL_SYLLABLE = /[\uAC00-\uD7A3]/
// What stands in a joined text for an operand that is not a string.
const OPERAND = "${…}"

/** A template, or a `+` chain of strings and other operands, as one text; null when it is
 * neither. */
function joinedText(node: ts.Node): string | null {
  if (ts.isTemplateExpression(node))
    return (
      node.head.text +
      node.templateSpans.map((span) => OPERAND + span.literal.text).join("")
    )
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    const operand = (side: ts.Expression) =>
      ts.isStringLiteralLike(side) ? side.text : (joinedText(side) ?? OPERAND)
    return operand(node.left) + operand(node.right)
  }
  return null
}

/**
 * The text a source puts on screen, from its syntax tree: every JSX text, every string in
 * the value of a SCREEN_ATTRIBUTES attribute, and every other string, template or `+` chain
 * that holds a Hangul syllable (every screen text of this app has one; codes, data-kpi
 * values and `credentials: "same-origin"` have none). A template and a `+` chain are judged
 * whole, so a word in a part without Hangul is seen: the template `Redis ${n}건`, the chain
 * `"Redis " + "오류"`. Comments are not in the tree. Known limit: a string without Hangul
 * outside those attributes (`label: "path"`), a constant shown through `title={T}`, a text
 * whose Hangul is only inside a substitution or a bracketed or conditional operand (that
 * operand stands as one `${…}`), and a part without Hangul joined by `+=` or `.join` (each
 * part is judged alone) are not seen; none of them holds an IMPLEMENTATION_WORDS word now.
 */
function screenTexts(file: string, text: string): string[] {
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  )
  const found: string[] = []
  function visit(node: ts.Node, inScreenAttribute: boolean) {
    const joined = joinedText(node)
    if (ts.isJsxText(node)) {
      found.push(node.text)
    } else if (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node)) {
      if (inScreenAttribute || HANGUL_SYLLABLE.test(node.text))
        found.push(node.text)
    } else if (joined !== null) {
      if (inScreenAttribute || HANGUL_SYLLABLE.test(joined)) found.push(joined)
    }
    const screen =
      inScreenAttribute ||
      (ts.isJsxAttribute(node) &&
        SCREEN_ATTRIBUTES.has(node.name.getText(source)))
    ts.forEachChild(node, (child) => visit(child, screen))
  }
  visit(source, false)
  return found
}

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

  it("tints no row or cell: every background is a neutral surface or a listed mark", () => {
    // The shadcn primitives in components/ui/ keep theirs for their own variants.
    const screens = Object.entries(SOURCES).filter(
      ([file]) =>
        (file.startsWith("/src/views/") ||
          file.startsWith("/src/components/")) &&
        !file.startsWith("/src/components/ui/")
    )
    const fills = screens.flatMap(([file, text]) =>
      // Up to the end of the class, whatever it holds: an opacity, `[#fff]`, `${…}`.
      [...text.matchAll(/(?<![\w-])bg-[^\s"'`]+/g)]
        .filter((match) => !SURFACES.includes(match[0]))
        .map((match) => `${file}: ${match[0]}`)
    )
    expect(fills.sort()).toEqual(
      FILLS_ALLOWED.map(({ file, fill }) => `${file}: ${fill}`).sort()
    )
    const properties = screens.flatMap(([file, text]) =>
      [...text.matchAll(BACKGROUND_PROPERTY)].map(
        (match) => `${file}: ${match[0]}`
      )
    )
    expect(properties.sort()).toEqual(BACKGROUND_PROPERTIES_ALLOWED)
  })

  it("draws tabular figures only in table columns", () => {
    const found: Record<string, number> = {}
    for (const [file, text] of Object.entries(SOURCES)) {
      const screen =
        file.startsWith("/src/views/") ||
        (file.startsWith("/src/components/") &&
          (!file.startsWith("/src/components/ui/") ||
            file === "/src/components/ui/table.tsx"))
      if (!screen) continue
      const occurrences = count(text, "tabular-nums")
      if (occurrences > 0) found[file] = occurrences
    }
    const allowed: Record<string, number> = {}
    for (const { file } of TABULAR_ALLOWED) {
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

  it("names no implementation word on screen", () => {
    const hits = new Set<string>()
    for (const [file, text] of Object.entries(SOURCES)) {
      if (!SCREEN_FILE.test(file)) continue
      for (const shown of screenTexts(file, text))
        for (const word of IMPLEMENTATION_WORDS)
          if (shown.includes(word)) hits.add(`${file}: ${word}`)
    }
    expect([...hits].sort()).toEqual(IMPLEMENTATION_WORDS_ALLOWED)
  })

  it("formats times with format.ts's three formatters only, all 24-hour by hourCycle", () => {
    const format = SOURCES["/src/lib/format.ts"]
    const built = [
      ...format.matchAll(/const (\w+) = new Intl\.DateTimeFormat\(/g),
    ].map((match) => match[1])
    expect(built).toEqual([
      "TIMESTAMP_FORMAT",
      "CLOCK_FORMAT",
      "WALL_CLOCK_FORMAT",
    ])
    expect(count(format, "new Intl.DateTimeFormat(")).toBe(built.length)
    // `hour12: false` can print KST midnight as 24; hourCycle "h23" cannot.
    const hour12 = Object.entries(SOURCES)
      .filter(([, text]) => text.includes("hour12"))
      .map(([file]) => file)
    expect(hour12).toEqual([])
  })

  it("names the zone as DISPLAY_TIME_ZONE_TAG, bar the 직접 지정 input labels", () => {
    const label = "DISPLAY_TIME_ZONE_LABEL"
    // Each input names the zone it is read in inside its own parentheses.
    const allowed = [
      "시작 ({DISPLAY_TIME_ZONE_LABEL})",
      "끝 ({DISPLAY_TIME_ZONE_LABEL}, 미포함)",
    ]
    const filters = "/src/components/period-picker.tsx"
    const found = Object.entries(SOURCES)
      .filter(
        ([file, text]) =>
          file !== "/src/lib/constants.ts" && text.includes(label)
      )
      .map(([file]) => file)
    expect(found).toEqual([filters])
    const text = SOURCES[filters]
    for (const literal of allowed) expect(text).toContain(literal)
    // The import, and the two labels.
    expect(count(text, label)).toBe(1 + allowed.length)
  })

  it("takes the bucket limits from the session, and restates only wmah-data's retention", () => {
    const constants = SOURCES["/src/lib/constants.ts"]
    // The backend enforces both and serves them as the session's audit_limits.
    for (const name of ["AUDIT_BUCKET_MIN_SECONDS", "AUDIT_BUCKETS_MAX"]) {
      const found = Object.entries(SOURCES)
        .filter(([, text]) => text.includes(name))
        .map(([file]) => file)
      expect(found, name).toEqual([])
    }
    // wmah-data's sink enforces it; key-vault does not, so the UI keeps one labelled copy.
    expect(constants).toMatch(/export const ACCESS_RETENTION_DAYS = \d+/)
    expect(constants).toContain("VAULT_SINK_ACCESS_RETENTION_DAYS")
  })

  it("colours the key banner from the refusal, not a literal", () => {
    const shell = SOURCES["/src/components/app-shell.tsx"]
    const tag = shell.match(/<\w+\b[^<>]*data-testid="key-banner"[^<>]*>/)
    expect(tag, "the key-banner element").not.toBeNull()
    expect(tag?.[0]).toContain("variant={keyBanner.variant}")
    expect(tag?.[0]).not.toMatch(/variant="/)
  })

  it("reads the stylesheet", () => {
    expect(INDEX_CSS).toContain('@import "tailwindcss";')
  })

  it("keys the one route boundary by the route, around the screen alone", () => {
    const app = SOURCES["/src/App.tsx"]
    const boundaries = [
      ...app.matchAll(
        /<React\.ViewTransition\b([^>]*)>([\s\S]*?)<\/React\.ViewTransition>/g
      ),
    ]
    expect(boundaries).toHaveLength(1)
    const [, props, children] = boundaries[0]
    // The key is what remounts a screen on every route change (a revealed value goes).
    expect(props).toMatch(/\bkey=\{JSON\.stringify\(route\)\}/)
    expect(props).toContain('default="none"')
    expect(children.trim()).toBe("<Screen route={route} />")
    expect(count(app, "<Screen ")).toBe(1)
    expect(count(app, "ViewTransition")).toBe(2)
  })

  it("starts transitions and deferred renders in App.tsx alone", () => {
    const hits = Object.entries(SOURCES)
      .filter(([file]) => file !== "/src/App.tsx")
      .flatMap(([file, text]) =>
        TRANSITION_APIS.filter((name) => text.includes(name)).map(
          (name) => `${file}: ${name}`
        )
      )
    expect(hits).toEqual([])
  })

  it("styles the classes the route boundary names", () => {
    const props = SOURCES["/src/App.tsx"].match(
      /<React\.ViewTransition\b([^>]*)>/
    )?.[1]
    const enter = props?.match(/\benter="([\w-]+)"/)?.[1]
    const exit = props?.match(/\bexit="([\w-]+)"/)?.[1]
    expect(enter, "enter class").toBeDefined()
    expect(exit, "exit class").toBeDefined()
    expect(INDEX_CSS).toContain(`::view-transition-new(.${enter})`)
    expect(INDEX_CSS).toContain(`::view-transition-old(.${exit})`)
  })

  it("keeps every motion role within its decided range", () => {
    const properties = rootProperties(INDEX_CSS)
    for (const [role, [low, high]] of Object.entries(MOTION_RANGES_MS)) {
      const ms = durationMs(properties, role)
      expect(ms, role).not.toBeNull()
      expect(ms, role).toBeGreaterThanOrEqual(low)
      expect(ms, role).toBeLessThanOrEqual(high)
    }
    // Every other motion duration is one of the base durations the roles name, so no
    // role escapes the ranges by not being listed.
    const unlisted = [...properties.keys()].filter(
      (name) =>
        name.startsWith("--motion-") &&
        !name.startsWith("--motion-duration-") &&
        !(name in MOTION_RANGES_MS) &&
        durationMs(properties, name) !== null
    )
    expect(unlisted).toEqual([])
    // The roles that are not durations are there for the screens that name them.
    expect(properties.get("--motion-focus-room")).toMatch(/^\d+px$/)
    expect(properties.get("--motion-stale-mark-opacity")).toMatch(/^0?\.\d+$/)
  })

  it("names no duration of its own outside components/ui/", () => {
    const hits = Object.entries(SOURCES)
      .filter(
        ([file]) =>
          file.endsWith(".tsx") && !file.startsWith("/src/components/ui/")
      )
      .flatMap(([file, text]) =>
        [...text.matchAll(DURATION_LITERAL)].map(
          (match) => `${file}: ${match[0]}`
        )
      )
    expect(hits).toEqual([])
  })

  it("turns every animation off under prefers-reduced-motion, view transitions included", () => {
    const block = cssBlock(INDEX_CSS, "@media (prefers-reduced-motion: reduce)")
    expect(block, "the reduced-motion block").not.toBeNull()
    const rules = new Map(
      [...(block ?? "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => [
        match[1].replace(/\s+/g, " ").trim(),
        match[2].replace(/\s+/g, " ").trim(),
      ])
    )
    const off = "animation: none !important;"
    expect(rules.get("*, *::before, *::after")).toBe(
      `${off} transition: none !important;`
    )
    expect(
      rules.get("::view-transition-group(*), ::view-transition-new(*)")
    ).toBe(off)
    expect(rules.get("::view-transition-old(*)")).toBe(`${off} opacity: 0;`)
  })

  it("keeps Web Storage to the theme alone; the open inventory groups are memory only", () => {
    const hits = Object.entries(SOURCES)
      .filter(([, text]) => /\b(?:localStorage|sessionStorage)\b/.test(text))
      .map(([file]) => file)
    expect(hits).toEqual(["/src/components/theme-provider.tsx"])
  })

  it("turns every transition off under the instant mark, by constants.ts's name", () => {
    expect(INDEX_CSS).toMatch(
      new RegExp(
        `\\[${literal(INSTANT_ATTR)}\\]\\s+\\*\\s*\\{\\s*transition:\\s*none\\s*!important;?\\s*\\}`
      )
    )
    const spelled = Object.entries(SOURCES)
      .filter(([file]) => file !== "/src/lib/constants.ts")
      .filter(([, text]) => text.includes(INSTANT_ATTR))
      .map(([file]) => file)
    expect(spelled).toEqual([])
  })

  it("mutes stale results and fades their marks, by constants.ts's name", () => {
    const stale = `\\[${literal(STALE_ATTR)}\\]`
    expect(INDEX_CSS).toMatch(
      new RegExp(
        `${stale},\\s*${stale}\\s+\\*\\s*\\{\\s*color:\\s*var\\(--muted-foreground\\);?\\s*\\}`
      )
    )
    expect(INDEX_CSS).toMatch(
      new RegExp(
        `${stale}\\s+svg,[^{]*\\{\\s*opacity:\\s*var\\(--motion-stale-mark-opacity\\);?\\s*\\}`
      )
    )
    const spelled = Object.entries(SOURCES)
      .filter(([file]) => file !== "/src/lib/constants.ts")
      .filter(([, text]) => text.includes(STALE_ATTR))
      .map(([file]) => file)
    expect(spelled).toEqual([])
  })

  it("fades content in over its role, by constants.ts's name", () => {
    const rule = INDEX_CSS.match(
      new RegExp(
        `\\[${literal(CONTENT_ENTER_ATTR)}\\]\\s*\\{\\s*animation:\\s*([\\w-]+)\\s+var\\(--motion-content-in\\)\\s+var\\(--motion-ease-entrance\\);?\\s*\\}`
      )
    )
    expect(rule, "the fade rule").not.toBeNull()
    expect(INDEX_CSS).toContain(`@keyframes ${rule?.[1]} {`)
    const spelled = Object.entries(SOURCES)
      .filter(([file]) => file !== "/src/lib/constants.ts")
      .filter(([, text]) => text.includes(CONTENT_ENTER_ATTR))
      .map(([file]) => file)
    expect(spelled).toEqual([])
  })

  it("hides sensitive nodes while a route is pending, by constants.ts's names", () => {
    expect(INDEX_CSS).toMatch(
      new RegExp(
        `\\[${literal(ROUTE_PENDING_ATTR)}\\]\\s+\\[${literal(SENSITIVE_ATTR)}\\]\\s*\\{\\s*visibility:\\s*hidden;?\\s*\\}`
      )
    )
    // Set and marked through the constants, never spelled out again.
    const spelled = Object.entries(SOURCES)
      .filter(([file]) => file !== "/src/lib/constants.ts")
      .filter(
        ([, text]) =>
          text.includes(ROUTE_PENDING_ATTR) || text.includes(SENSITIVE_ATTR)
      )
      .map(([file]) => file)
    expect(spelled).toEqual([])
    expect(SOURCES["/src/App.tsx"]).toContain(
      "toggleAttribute(ROUTE_PENDING_ATTR, pending)"
    )
    expect(SOURCES["/src/components/reveal-panel.tsx"]).toMatch(
      /<code\s+\{\.\.\.SENSITIVE\}\s+data-testid="revealed-value"/
    )
  })

  it("clips the screen being left to the window while a navigation is pending", () => {
    // The clip is the leaving screen's own inline style, set and taken off with the
    // pending attribute: no inherited property or selector makes the rest of the page
    // recompute its style.
    const app = SOURCES["/src/App.tsx"]
    expect(app).toContain('document.querySelector("main")?.lastElementChild')
    expect(app).toContain(
      "leaving.style.clipPath = `inset(${above}px -${ROUTE_CLIP_SIDE_OUTSET_PX}px calc(100% - ${foot}px) -${ROUTE_CLIP_SIDE_OUTSET_PX}px)`"
    )
    expect(app).toContain('clipped.current.style.removeProperty("clip-path")')
    expect(INDEX_CSS).not.toContain("clip-path")
    // The screen is main's last child: nothing follows the children in main.
    expect(SOURCES["/src/components/app-shell.tsx"]).toMatch(
      /\{children\}\s*<\/main>/
    )
  })
})
