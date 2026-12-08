import { describe, expect, it } from "vitest"

import { stripWoffSources } from "@/lib/dist-rules"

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
