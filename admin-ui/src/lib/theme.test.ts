import ts from "typescript"
import { describe, expect, it } from "vitest"

import css from "@/index.css?raw"

// The theme's contrast, read from the tokens themselves (index.css): a token moved below
// what it is drawn for fails here, in both themes. axe judges what the e2e lane happens to
// show; this judges every pair the screens can show, a translucent colour as it is mixed
// with what is under it. What `opacity-*` fades is left out: a disabled control, which WCAG
// exempts, and the magnifier in a search box.

const TEXT_MIN = 4.5 // WCAG 2.2, 1.4.3
const NON_TEXT_MIN = 3 // WCAG 2.2, 1.4.11: control borders, the focus ring, a chart's marks

const SURFACES = ["background", "card", "popover"] as const

const on = (fronts: readonly string[], backs: readonly string[]) =>
  fronts.flatMap((front) => backs.map((back) => [front, back] as const))

const INKS = [
  "foreground",
  "muted-foreground",
  "link",
  "destructive",
  "success",
  "warning",
  "info",
] as const

const TEXT_PAIRS = [
  // A table's head and the bar over the audit results are muted.
  ...on(INKS, [...SURFACES, "muted"]),
  ["card-foreground", "card"],
  ["popover-foreground", "popover"],
  ["secondary-foreground", "secondary"],
  // A popup's picked row, and the 자기 시크릿 mark on one.
  ...on(["accent-foreground", "warning"], ["accent"]),
  ["primary-foreground", "primary"],
  ["primary-foreground", "primary-hover"],
  ...on(["sidebar-foreground", "muted-foreground"], ["sidebar", "muted"]),
  ["sidebar-accent-foreground", "sidebar-accent"],
  ["sidebar-primary-foreground", "sidebar-primary"],
] as const

const NON_TEXT_PAIRS = [
  ...on(["input", "ring"], SURFACES),
  ["sidebar-ring", "sidebar"],
  // A switch: its track when on, and the dark theme's thumb on the track when off. (Off, the
  // track is --input, above; the light thumb is the card's colour.)
  ["primary", "card"],
  ["foreground", "input"],
  // The bar beside the menu's current screen.
  ["primary", "sidebar-accent"],
  ...on(["chart-1", "chart-2", "chart-3", "chart-4", "chart-5"], ["card"]),
  // The bars drawn on a track.
  ...on(["chart-1", "warning"], ["muted"]),
] as const

// Every class that draws a token translucent, with the state it is for, as it is written: what
// stands on it, or that it is a text itself, and the surfaces it is over.
const TRANSLUCENT: {
  what: string
  classes: readonly string[]
  over: readonly string[]
  texts?: readonly string[]
  marks?: readonly string[]
}[] = [
  {
    what: "a hovered or open table row, a ghost button, a dialog's foot",
    classes: [
      "bg-muted/50",
      "hover:bg-muted/50",
      "dark:hover:bg-muted/50",
      "has-aria-expanded:bg-muted/50",
    ],
    over: SURFACES,
    texts: INKS,
  },
  {
    what: "inside a field",
    classes: ["dark:bg-input/30"],
    over: SURFACES,
    texts: ["foreground", "muted-foreground"],
  },
  {
    what: "inside a select under the pointer: its value and its chevron",
    classes: ["dark:hover:bg-input/50"],
    over: ["card"],
    texts: ["foreground"],
    marks: ["muted-foreground"],
  },
  {
    what: "an error's description",
    classes: ["*:data-[slot=alert-description]:text-destructive/90"],
    over: ["card"],
  },
]
// ... but the ones no reader depends on, or no screen draws.
const TRANSLUCENT_NOT_JUDGED: { why: string; classes: readonly string[] }[] = [
  {
    why: "a popup's hairline; its own surface sets it off",
    classes: ["ring-foreground/10"],
  },
  {
    why: "a disabled field, which WCAG exempts",
    classes: [
      "disabled:bg-input/50",
      "dark:disabled:bg-input/80",
      "has-disabled:bg-input/50",
      "dark:has-disabled:bg-input/80",
    ],
  },
  {
    // source-rules.test.ts lists every destructive a screen chooses: alerts and marks.
    why: "a destructive badge or button; no screen has one",
    classes: [
      "bg-destructive/10",
      "dark:bg-destructive/20",
      "hover:bg-destructive/20",
      "dark:hover:bg-destructive/30",
      "[a]:hover:bg-destructive/20",
    ],
  },
  {
    why: "a badge that is a link; none is",
    classes: ["[a]:hover:bg-secondary/80"],
  },
  {
    why: "a key in a tooltip; there is no tooltip",
    classes: [
      "in-data-[slot=tooltip-content]:bg-background/20",
      "dark:in-data-[slot=tooltip-content]:bg-background/10",
    ],
  },
  {
    why: "a label that is a choice card; no screen has one",
    classes: [
      "has-data-checked:border-primary/30",
      "has-data-checked:bg-primary/5",
      "dark:has-data-checked:border-primary/20",
      "dark:has-data-checked:bg-primary/10",
      "has-[>[data-slot=field]]:not-has-[:disabled,[data-disabled]]:hover:bg-muted/50",
    ],
  },
]

// Each mark index.css draws translucent while a new search reads.
const STALE_MARKS = ["chart-1", "destructive", "muted-foreground"] as const

/** The custom properties of the one `selector { … }` block that sets colours. */
function tokens(selector: string): Record<string, string> {
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, "")
  const found: Record<string, string> = {}
  for (const [, name, body] of rules.matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
    if (name.trim() !== selector) continue
    for (const [, token, value] of body.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g))
      found[token] = value.trim()
  }
  return found
}

const components = import.meta.glob<string>(
  ["/src/**/*.{ts,tsx}", "!/src/**/*.test.{ts,tsx}"],
  { query: "?raw", import: "default", eager: true }
)

const light = tokens(":root")
const dark = tokens(".dark")
const THEMES = { light, dark: { ...light, ...dark } }

type Rgb = [number, number, number]

function rgb(theme: Record<string, string>, token: string): Rgb {
  expect(theme[token], `--${token}`).toMatch(/^#[0-9a-f]{6}$/)
  return [1, 3, 5].map((at) =>
    parseInt(theme[token].slice(at, at + 2), 16)
  ) as Rgb
}

function luminance(colour: Rgb): number {
  const [red, green, blue] = colour.map((value) => {
    const channel = value / 255
    return channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

function mixed(front: Rgb, back: Rgb, opacity: number): Rgb {
  return front.map(
    (value, channel) => value * opacity + back[channel] * (1 - opacity)
  ) as Rgb
}

function contrast(front: Rgb, back: Rgb): number {
  const [darker, lighter] = [luminance(front), luminance(back)].sort(
    (a, b) => a - b
  )
  return (lighter + 0.05) / (darker + 0.05)
}

describe.each(Object.entries(THEMES))("the %s theme", (_name, theme) => {
  it.each([
    ...TEXT_PAIRS.map((pair) => [...pair, TEXT_MIN] as const),
    ...NON_TEXT_PAIRS.map((pair) => [...pair, NON_TEXT_MIN] as const),
  ])("--%s on --%s is at least %s:1", (front, back, minimum) => {
    expect(
      contrast(rgb(theme, front), rgb(theme, back))
    ).toBeGreaterThanOrEqual(minimum)
  })

  it.each(STALE_MARKS)("--%s drawn stale on a card is at least 3:1", (mark) => {
    const opacity = Number(light["motion-stale-mark-opacity"])
    const card = rgb(theme, "card")
    expect(
      contrast(mixed(rgb(theme, mark), card, opacity), card)
    ).toBeGreaterThanOrEqual(NON_TEXT_MIN)
  })

  it.each(
    TRANSLUCENT.flatMap(({ classes, ...judged }) =>
      classes.map((drawnAs) => [drawnAs, judged] as const)
    )
  )(
    "%s keeps its contrast as mixed with what is under it",
    (drawnAs, { over, texts = [], marks = [] }) => {
      const [, kind, token, percent] =
        drawnAs.match(/(?:^|:)(bg|text)-([\w-]+)\/(\d+)$/) ?? []
      for (const surface of over) {
        const under = rgb(theme, surface)
        const colour = mixed(rgb(theme, token), under, Number(percent) / 100)
        const pairs =
          kind === "text"
            ? [["itself", colour, under, TEXT_MIN] as const]
            : [
                ...texts.map((ink) => [ink, TEXT_MIN] as const),
                ...marks.map((ink) => [ink, NON_TEXT_MIN] as const),
              ].map(
                ([ink, minimum]) =>
                  [ink, rgb(theme, ink), colour, minimum] as const
              )
        expect(pairs.length).toBeGreaterThan(0)
        for (const [ink, front, back, minimum] of pairs)
          expect(
            contrast(front, back),
            `${ink}, over --${surface}`
          ).toBeGreaterThanOrEqual(minimum)
      }
    }
  )

  it.each(["command", "select"])(
    "a %s popup's picked row is marked at its edge, 3:1 against the row and the popup",
    (name) => {
      // Its fill alone is all but the popup's colour (1.02:1 in the dark theme).
      const source = components[`/src/components/ui/${name}.tsx`]
      const [, row, bar] =
        source.match(
          /\b(?:data-selected|focus):bg-([\w-]+)\b.*?\b(?:data-selected|focus):shadow-\[inset_2px_0_var\(--color-([\w-]+)\)\]/
        ) ?? []
      expect(bar).toBeDefined()
      expect(theme[row]).not.toBe(theme.popover)
      for (const back of [row, "popover"])
        expect(
          contrast(rgb(theme, bar), rgb(theme, back)),
          `--${bar} on --${back}`
        ).toBeGreaterThanOrEqual(NON_TEXT_MIN)
    }
  )
})

it("the dark theme sets every colour itself, inheriting none from the light one", () => {
  const colours = Object.keys(light).filter((token) =>
    /^(#|rgb\(|transparent)/.test(light[token])
  )
  expect(colours).toContain("background")
  expect(colours.filter((token) => !(token in dark))).toEqual([])
})

it("the dark theme tells the browser so, for the controls it draws itself", () => {
  // Or a date field's calendar button is black on the dark card.
  expect(css).toMatch(/\n\.dark\s*\{[^}]*\bcolor-scheme:\s*dark;/)
})

// A colour written out, or one of Tailwind's own (bg-black/10, text-red-600), does not follow
// the theme.
const COLOUR_UTILITY =
  "(?:bg|text|(?:border|divide)(?:-[trblxyse])?|ring(?:-offset)?|fill|stroke|from|to|via|shadow|outline|decoration|caret|accent|placeholder)"
const LITERAL_COLOUR = new RegExp(
  [
    "#[0-9a-f]{3,8}\\b",
    "\\b(?:rgba?|hsla?|hwb|(?:ok)?(?:lab|lch)|color)\\(",
    `\\b${COLOUR_UTILITY}-(?:white|black|[a-z]+-\\d{2,3})\\b`,
  ].join("|"),
  "gi"
)
// ... or one of CSS's 148 colour names (CSS Color 4, https://www.w3.org/TR/css-color-4/#named-colors;
// the same list as the color-name package), anywhere in a string: a class (text-[red],
// shadow-[0_0_0_2px_red]), an attribute (fill="black"), a style (border: "1px solid red"),
// a CSS value (white 3px 5px). A word glued to a letter, a digit or a hyphen is another word,
// so text-red-500 is the rule above's.
const NAMED_COLOURS = new Set(
  `
  aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue
  blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue
  cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey
  darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon
  darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet
  deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen
  fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew
  hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon
  lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey
  lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey
  lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine
  mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue
  mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose
  moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid
  palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink
  plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon
  sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey
  snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white
  whitesmoke yellow yellowgreen
  `
    .trim()
    .split(/\s+/)
)
// One whole class, its variants included: dark:hover:bg-input/50.
const TRANSLUCENT_CLASS = new RegExp(
  `(?:^|:)${COLOUR_UTILITY}-[a-z][\\w-]*/(?:\\d+|\\[.+\\])!?$`
)

/** `source` without its comments, whose issue numbers read as colours: a JSX comment, a
 * block comment that starts its line, a line comment. A slash and a star in a screen's
 * text (the own-secret paths' glob) start no comment, so no code after them is lost. */
function code(source: string): string {
  return source
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, "")
    .replace(/^\s*\/\*[\s\S]*?\*\//gm, "")
    .replace(/(?<=^|\s)\/\/.*$/gm, "")
}

/** The text of every string `source` writes, as the compiler reads it: a quoted one, a JSX
 * attribute's, each part of a template, however many lines it takes and inside another
 * template's `${…}`. Matching quotes in the raw text loses what spans lines. */
function strings(source: string): string[] {
  const found: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node))
      found.push(node.text)
    ts.forEachChild(node, visit)
  }
  visit(
    ts.createSourceFile(
      "source.tsx",
      source,
      ts.ScriptTarget.Latest,
      false,
      ts.ScriptKind.TSX
    )
  )
  return found
}

/** Every colour `source` writes out instead of naming its token. */
function colourLiterals(source: string): string[] {
  const named = strings(source).flatMap((text) =>
    (text.match(/(?<![a-z0-9-])[a-z]+(?![a-z0-9-])/gi) ?? []).filter((word) =>
      NAMED_COLOURS.has(word.toLowerCase())
    )
  )
  return [
    ...[...source.matchAll(LITERAL_COLOUR)].map(([literal]) => literal),
    ...named,
  ]
}

describe("the components", () => {
  const sources = Object.entries(components).map(
    ([path, source]) => [path, code(source)] as const
  )

  it("take every colour from a token", () => {
    expect(sources.length).toBeGreaterThan(0)
    expect(NAMED_COLOURS.size).toBe(148)
    const found = sources.flatMap(([path, source]) =>
      colourLiterals(source).map((literal) => `${path}: ${literal}`)
    )
    expect(found).toEqual([])
  })

  it.each([
    'className="text-[#000]"',
    'className="border-[#333]"',
    'className="fill-[#1234]"',
    'className="bg-[oklab(0.5_0_0)]"',
    'className="text-[red]"',
    'className="border-t-red-500"',
    'className="caret-red-500"',
    'className="divide-slate-200"',
    'className="ring-offset-white"',
    'className="bg-black/10"',
    'className="shadow-[0_0_0_2px_red]"',
    'className="bg-[linear-gradient(red,blue)]"',
    'className="outline-[red]"',
    'fill="black"',
    "stopColor='red'",
    'stroke={"red"}',
    'style={{ color: "white" }}',
    'style={{ background: "White" }}',
    'style={{ border: "1px solid red" }}',
    'style={{ boxShadow: "0 0 0 2px red" }}',
    'style={{ caretColor: "red" }}',
    "style={{ backgroundColor: `navy` }}",
    'style={{ backgroundImage: "repeating-linear-gradient(-45deg, var(--card) 0 3px, white 3px 5px)" }}',
    // Over several lines, and inside another template.
    "className={`flex\n  text-[red]`}",
    "className={cn(`flex`, open && `\n  border-[navy]\n`)}",
    "className={`flex ${open ? `fill-[red]` : ``}`}",
    'className="flex\n  shadow-[0_0_0_2px_red]"',
  ])("%s would be found", (literal) => {
    expect(colourLiterals(code(`<p ${literal} /> // #107`))).not.toEqual([])
  })

  it.each([
    'fill="none"',
    'stroke="currentColor"',
    'color: "inherit"',
    'background: "transparent"',
    'aria-label="redirect, bluetooth, tannery"',
  ])("%s would not", (allowed) => {
    expect(colourLiterals(`<p ${allowed} />`)).toEqual([])
  })

  it("a slash and a star in a screen's text hide no code after them", () => {
    const source =
      "<p>(*/wmah-vault-admin/*)</p>\n" +
      '<span className="text-[#000]" />\n' +
      "{/* a note */}\n"
    expect(colourLiterals(code(source))).toEqual(["#000"])
  })

  it("draw no token translucent but the ones judged above or named there", () => {
    // So a focus ring or an error's border is a token at full strength, which the pairs hold.
    const found = sources.flatMap(([, source]) =>
      source.split(/["'`\s]+/).filter((word) => TRANSLUCENT_CLASS.test(word))
    )
    expect([...new Set(found)].sort()).toEqual(
      [...TRANSLUCENT, ...TRANSLUCENT_NOT_JUDGED]
        .flatMap(({ classes }) => classes)
        .sort()
    )
  })
})
