import { describe, expect, it } from "vitest"

import {
  DIST_CSS_MAX_BYTES,
  DIST_FIRST_LOAD_JS_GZIP_MAX_BYTES,
  DIST_JS_CHUNK_MAX_BYTES,
  DIST_JS_GZIP_MAX_BYTES,
  DIST_TOTAL_MAX_BYTES,
  distSummary,
  distViolations,
  stripWoffSources,
  type DistFile,
} from "@/lib/dist-rules"

// One @font-face as Vite prints Fontsource's rule in the built CSS.
const FACE = (slice: string) =>
  `@font-face{font-family:IBM Plex Sans KR;font-weight:400;` +
  `src:url(/vault-admin/assets/ibm-plex-sans-kr-${slice}-400-normal-A1.woff2)format("woff2"),` +
  `url(/vault-admin/assets/ibm-plex-sans-kr-${slice}-400-normal-B2.woff)format("woff");` +
  `unicode-range:U+AC00-AC0F}`

describe("stripWoffSources", () => {
  it("removes every woff source and keeps the woff2 ones", () => {
    const css = `body{margin:0}${FACE("0")}${FACE("1")}`

    expect(stripWoffSources(css)).toBe(
      `body{margin:0}` +
        `@font-face{font-family:IBM Plex Sans KR;font-weight:400;` +
        `src:url(/vault-admin/assets/ibm-plex-sans-kr-0-400-normal-A1.woff2)format("woff2");` +
        `unicode-range:U+AC00-AC0F}` +
        `@font-face{font-family:IBM Plex Sans KR;font-weight:400;` +
        `src:url(/vault-admin/assets/ibm-plex-sans-kr-1-400-normal-A1.woff2)format("woff2");` +
        `unicode-range:U+AC00-AC0F}`
    )
  })

  it("also matches quoted urls and spaced source lists", () => {
    const css = `src: url("a.woff2") format("woff2"), url('b.woff') format('woff');`

    expect(stripWoffSources(css)).toBe(`src: url("a.woff2") format("woff2");`)
  })

  it("matches a source whose url is still the build's placeholder", () => {
    const css =
      `src: url(__VITE_ASSET__A1__) format('woff2'), ` +
      `url(__VITE_ASSET__B2__) format('woff');`

    expect(stripWoffSources(css)).toBe(
      `src: url(__VITE_ASSET__A1__) format('woff2');`
    )
  })

  it("leaves CSS without woff sources unchanged", () => {
    const css = `src:url(/vault-admin/assets/x.woff2)format("woff2");`

    expect(stripWoffSources(css)).toBe(css)
  })
})

const BASE = "/vault-admin/"

// Sizes follow the text unless a test states them.
function file(
  path: string,
  text = "",
  sizes: Partial<Pick<DistFile, "bytes" | "gzipBytes">> = {}
): DistFile {
  return { path, bytes: text.length, gzipBytes: text.length, text, ...sizes }
}

// A page as Vite writes it: the entry chunk as a script, the chunks it imports statically
// as modulepreloads.
const PAGE = (entry: string, ...preloads: string[]) =>
  file(
    "index.html",
    `<script type="module" crossorigin src="/vault-admin/assets/${entry}"></script>` +
      preloads
        .map(
          (name) =>
            `<link rel="modulepreload" crossorigin href="/vault-admin/assets/${name}">`
        )
        .join("")
  )

// A dist as the build writes it: the woff2 a CSS url() names, the public/ copy, a chunk the
// page does not name because only an import() reaches it.
const CLEAN: DistFile[] = [
  PAGE("index-A1.js", "vendor-B2.js"),
  file("vite.svg", "<svg></svg>"),
  file("assets/index-A1.js", "x".repeat(300), { gzipBytes: 30 }),
  file("assets/vendor-B2.js", "x".repeat(500), { gzipBytes: 50 }),
  file("assets/palette-H8.js", "x".repeat(200), { gzipBytes: 20 }),
  file("assets/x-400-normal-C3.woff2", "wOF2"),
  file(
    "assets/index-D4.css",
    `@font-face{src:url(/vault-admin/assets/x-400-normal-C3.woff2)format("woff2")}` +
      `.icon{background:url("data:image/svg+xml;base64,PHN2Zy8+")}`
  ),
]

// CLEAN's sizes, as the budgets read them.
const CLEAN_BYTES = CLEAN.reduce((sum, f) => sum + f.bytes, 0)
const CLEAN_FIRST_LOAD_JS_GZIP = 30 + 50
const CLEAN_JS_GZIP = CLEAN_FIRST_LOAD_JS_GZIP + 20
const CLEAN_CSS = CLEAN.find((f) => f.path.endsWith(".css"))!.bytes

describe("distViolations", () => {
  it("passes a clean dist", () => {
    expect(distViolations(CLEAN, BASE)).toEqual([])
  })

  it("flags Geist in a file name, public/ copies included", () => {
    const dist = [...CLEAN, file("geist-probe.woff2", "wOF2")]

    expect(distViolations(dist, BASE)).toEqual([
      "geist-probe.woff2: its name matches /geist/i",
    ])
  })

  it("flags Geist in a file's text", () => {
    const dist = [
      ...CLEAN,
      file(
        "assets/extra-E5.css",
        `@font-face{font-family:Geist Variable;src:url(/vault-admin/assets/x-400-normal-C3.woff2)}`
      ),
    ]

    expect(distViolations(dist, BASE)).toEqual([
      "assets/extra-E5.css: its text matches /geist/i",
    ])
  })

  it("flags a woff file", () => {
    const dist = [...CLEAN, file("assets/x-400-normal-F6.woff", "wOFF")]

    expect(distViolations(dist, BASE)).toEqual([
      "assets/x-400-normal-F6.woff: a .woff file (the build ships woff2 only)",
    ])
  })

  it("flags a CSS url() with no file behind it", () => {
    const dist = CLEAN.filter((f) => !f.path.endsWith(".woff2"))

    expect(distViolations(dist, BASE)).toEqual([
      "assets/index-D4.css: url(/vault-admin/assets/x-400-normal-C3.woff2) names no file of the dist",
    ])
  })

  it("flags a url outside the base, since it names no file of the dist", () => {
    const dist = [
      ...CLEAN,
      file(
        "assets/extra-E5.css",
        `a{background:url('/assets/x-400-normal-C3.woff2')}`
      ),
    ]

    expect(distViolations(dist, BASE)).toEqual([
      "assets/extra-E5.css: url(/assets/x-400-normal-C3.woff2) names no file of the dist",
    ])
  })

  it("passes a dist exactly at every size budget", () => {
    const page = PAGE("index-A1.js")
    const dist = [
      page,
      file("assets/index-A1.js", "", {
        bytes: DIST_JS_CHUNK_MAX_BYTES,
        gzipBytes: DIST_FIRST_LOAD_JS_GZIP_MAX_BYTES,
      }),
      file("assets/palette-H8.js", "", {
        gzipBytes: DIST_JS_GZIP_MAX_BYTES - DIST_FIRST_LOAD_JS_GZIP_MAX_BYTES,
      }),
      file("assets/index-D4.css", "", { bytes: DIST_CSS_MAX_BYTES }),
      file("assets/x-400-normal-C3.woff2", "", {
        bytes:
          DIST_TOTAL_MAX_BYTES -
          page.bytes -
          DIST_JS_CHUNK_MAX_BYTES -
          DIST_CSS_MAX_BYTES,
      }),
    ]

    expect(distViolations(dist, BASE)).toEqual([])
  })

  it("flags a JS chunk over its budget", () => {
    const dist = [
      ...CLEAN,
      file("assets/big-G7.js", "", {
        bytes: DIST_JS_CHUNK_MAX_BYTES + 1,
        gzipBytes: 0,
      }),
    ]

    expect(distViolations(dist, BASE)).toEqual([
      `assets/big-G7.js: ${DIST_JS_CHUNK_MAX_BYTES + 1} B, over the ${DIST_JS_CHUNK_MAX_BYTES} B JS chunk budget`,
    ])
  })

  it("flags the first-load JS over its gzip budget", () => {
    const dist = CLEAN.map((f) =>
      f.path === "assets/vendor-B2.js"
        ? { ...f, gzipBytes: DIST_FIRST_LOAD_JS_GZIP_MAX_BYTES }
        : f
    )

    expect(distViolations(dist, BASE)).toEqual([
      `first-load JS gzip ${30 + DIST_FIRST_LOAD_JS_GZIP_MAX_BYTES} B, over the ${DIST_FIRST_LOAD_JS_GZIP_MAX_BYTES} B budget`,
    ])
  })

  it("counts a chunk only an import() reaches in all the JS, not in the first load", () => {
    const dist = CLEAN.map((f) =>
      f.path === "assets/palette-H8.js"
        ? { ...f, gzipBytes: DIST_FIRST_LOAD_JS_GZIP_MAX_BYTES }
        : f
    )

    expect(distViolations(dist, BASE)).toEqual([])
  })

  it.each([
    ["no page", CLEAN.filter((f) => f.path !== "index.html")],
    ["a page that names no JS", [file("index.html"), ...CLEAN.slice(1)]],
  ])("flags %s, whose first load cannot be measured", (_what, dist) => {
    expect(distViolations(dist, BASE)).toEqual(["index.html: names no JS file"])
  })

  it.each([
    ["an inline script", `<script>start()</script>`, ""],
    [
      "a query after the name",
      `<script type="module" src="/vault-admin/assets/big-G7.js?v=1"></script>`,
      "/vault-admin/assets/big-G7.js?v=1",
    ],
    [
      "a path relative to the page",
      `<script type='module' src='./assets/big-G7.js'></script>`,
      "./assets/big-G7.js",
    ],
    [
      "a file that is not there",
      `<link rel="modulepreload" crossorigin href="/vault-admin/assets/gone-Z9.js">`,
      "/vault-admin/assets/gone-Z9.js",
    ],
    [
      "another extension",
      `<link href="/vault-admin/assets/big-G7.mjs" rel="modulepreload">`,
      "/vault-admin/assets/big-G7.mjs",
    ],
  ])("flags page JS it cannot count: %s", (_what, tag, url) => {
    const [page, ...rest] = CLEAN
    const dist = [
      file("index.html", page.text + tag),
      ...rest,
      file("assets/big-G7.js"),
      file("assets/big-G7.mjs"),
    ]

    expect(distViolations(dist, BASE)).toEqual([
      `index.html: its JS "${url}" is no .js file of the dist`,
    ])
  })

  it("counts a file the page names in single quotes", () => {
    const [page, ...rest] = CLEAN
    const dist = [
      file(
        "index.html",
        page.text +
          `<script type='module' src='/vault-admin/assets/big-G7.js'></script>`
      ),
      ...rest,
      file("assets/big-G7.js", "", {
        gzipBytes: DIST_FIRST_LOAD_JS_GZIP_MAX_BYTES,
      }),
    ]

    expect(distViolations(dist, BASE)).toEqual([
      `first-load JS gzip ${CLEAN_FIRST_LOAD_JS_GZIP + DIST_FIRST_LOAD_JS_GZIP_MAX_BYTES} B, over the ${DIST_FIRST_LOAD_JS_GZIP_MAX_BYTES} B budget`,
    ])
  })

  it("flags the JS over its gzip budget", () => {
    const dist = [
      ...CLEAN,
      file("assets/big-G7.js", "", { gzipBytes: DIST_JS_GZIP_MAX_BYTES }),
    ]

    expect(distViolations(dist, BASE)).toEqual([
      `JS gzip ${CLEAN_JS_GZIP + DIST_JS_GZIP_MAX_BYTES} B, over the ${DIST_JS_GZIP_MAX_BYTES} B budget`,
    ])
  })

  it("flags the CSS over its budget", () => {
    const dist = [
      ...CLEAN,
      file("assets/big-G7.css", "", { bytes: DIST_CSS_MAX_BYTES }),
    ]

    expect(distViolations(dist, BASE)).toEqual([
      `CSS ${CLEAN_CSS + DIST_CSS_MAX_BYTES} B, over the ${DIST_CSS_MAX_BYTES} B budget`,
    ])
  })

  it("flags the dist over its total budget", () => {
    const dist = [
      ...CLEAN,
      file("assets/big-G7.woff2", "", { bytes: DIST_TOTAL_MAX_BYTES }),
    ]

    expect(distViolations(dist, BASE)).toEqual([
      `dist ${CLEAN_BYTES + DIST_TOTAL_MAX_BYTES} B, over the ${DIST_TOTAL_MAX_BYTES} B budget`,
    ])
  })
})

describe("distSummary", () => {
  it("counts files, each size against its budget, woff and Geist", () => {
    expect(distSummary(CLEAN, BASE)).toBe(
      `dist rules: 7 files, ${CLEAN_BYTES} B of ${DIST_TOTAL_MAX_BYTES}, ` +
        `JS max chunk 500 B of ${DIST_JS_CHUNK_MAX_BYTES}, ` +
        `first-load JS gzip ${CLEAN_FIRST_LOAD_JS_GZIP} B of ${DIST_FIRST_LOAD_JS_GZIP_MAX_BYTES}, ` +
        `JS gzip ${CLEAN_JS_GZIP} B of ${DIST_JS_GZIP_MAX_BYTES}, ` +
        `CSS ${CLEAN_CSS} B of ${DIST_CSS_MAX_BYTES}, woff 0, geist 0`
    )
  })
})
