import { describe, expect, it } from "vitest"

import {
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

  it("leaves CSS without woff sources unchanged", () => {
    const css = `src:url(/vault-admin/assets/x.woff2)format("woff2");`

    expect(stripWoffSources(css)).toBe(css)
  })
})

const BASE = "/vault-admin/"

function file(path: string, text = ""): DistFile {
  return { path, bytes: text.length, text }
}

// A dist as the build writes it: the woff2 a CSS url() names, the public/ copy.
const CLEAN: DistFile[] = [
  file("index.html", `<script src="/vault-admin/assets/index-A1.js"></script>`),
  file("vite.svg", "<svg></svg>"),
  file("assets/index-A1.js", "x".repeat(300)),
  file("assets/vendor-B2.js", "x".repeat(500)),
  file("assets/x-400-normal-C3.woff2", "wOF2"),
  file(
    "assets/index-D4.css",
    `@font-face{src:url(/vault-admin/assets/x-400-normal-C3.woff2)format("woff2")}` +
      `.icon{background:url("data:image/svg+xml;base64,PHN2Zy8+")}`
  ),
]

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
})

describe("distSummary", () => {
  it("counts files, the largest JS chunk, CSS bytes, woff and Geist", () => {
    const css = CLEAN.find((f) => f.path.endsWith(".css"))!

    expect(distSummary(CLEAN)).toBe(
      `dist rules: 6 files, JS max chunk 500 B, CSS ${css.bytes} B, woff 0, geist 0`
    )
  })
})
