// Rules for the build output, as pure string work: vite.config.ts hands over the bundle's
// CSS and the files written to outDir, gzipped there (the app project typechecks against
// `vite/client` only, so nothing here reads disk or compresses).

/** A font file. The build never inlines one into the CSS (`build.assetsInlineLimit`). */
export const FONT_FILE = /\.woff2?$/

/** A woff file. The build ships woff2 only. */
export const WOFF_FILE = /\.woff$/

// `,url(<file>.woff)format("woff")`: the fallback Fontsource lists after each woff2
// source, as Vite prints it in the built CSS.
const WOFF_SOURCE =
  /,\s*url\(\s*(["']?)[^"')]+\.woff\1\s*\)\s*format\(\s*(["'])woff\2\s*\)/g

/** The CSS with every woff source removed; the woff2 sources stay. */
export function stripWoffSources(css: string): string {
  return css.replace(WOFF_SOURCE, "")
}

/** Geist is the font #104 replaced; nothing in the dist may carry it again. */
const GEIST = /geist/i

// `url(…)` in CSS, quoted or not; group 2 is the reference.
const CSS_URL = /url\(\s*(["']?)([^"')]+)\1\s*\)/g

/** The page every visit starts from. */
const PAGE = "index.html"

// A JS file PAGE names. Vite writes the entry there as a script and every chunk the entry
// imports statically, however deep, as a modulepreload: together, what a browser fetches
// before the first screen. A chunk behind an import() is not among them.
const PAGE_JS = /\b(?:src|href)="([^"]+\.js)"/g

// Size budgets (#112), set on the bundle after the follow-ups: the build of bd28882 on
// 2026-12-08, measured + ≈ 3 % and rounded up to the kB. A release that needs more raises
// the number here with its own measurement; the build fails until it does.

/** Any one JS chunk: Vite's default `build.chunkSizeWarningLimit`, not raised. Largest at
 * bd28882 (2026-12-08): the vendor chunk, 269602 B. */
export const DIST_JS_CHUNK_MAX_BYTES = 500_000

/** The JS fetched before the first screen, gzipped, summed: 177616 B on 2026-12-16, once
 * the command palette loads on first open. The number is the one set at bd28882, when all
 * the JS (190665 B) was fetched first: what the palette left is room for the screens. */
export const DIST_FIRST_LOAD_JS_GZIP_MAX_BYTES = 197_000

/** Every JS chunk gzipped, summed, the ones fetched on demand included: 196395 B on
 * 2026-12-16. Splitting a chunk off lowers the first load and raises this a little. */
export const DIST_JS_GZIP_MAX_BYTES = 203_000

/** Every CSS file: 227938 B at bd28882 (2026-12-08). */
export const DIST_CSS_MAX_BYTES = 235_000

/** Every file written to outDir, fonts and public/ copies included: 4435741 B at bd28882
 * (2026-12-08). */
export const DIST_TOTAL_MAX_BYTES = 4_569_000

/** A file the build wrote, as the rules read it. */
export interface DistFile {
  /** Relative to outDir, `/`-separated. */
  path: string
  bytes: number
  /** Gzipped at node:zlib's default level. */
  gzipBytes: number
  /** Decoded as UTF-8: in a binary file the ASCII runs survive, as `grep` sees them. */
  text: string
}

// What the budgets read.
function sizesOf(files: readonly DistFile[], base: string) {
  const js = files.filter((file) => file.path.endsWith(".js"))
  const page = files.find((file) => file.path === PAGE)?.text ?? ""
  const named = new Set([...page.matchAll(PAGE_JS)].map(([, url]) => url))
  const firstLoadJs = js.filter((file) => named.has(base + file.path))
  const sum = (some: readonly DistFile[], size: (file: DistFile) => number) =>
    some.reduce((total, file) => total + size(file), 0)
  return {
    js,
    firstLoadJs,
    firstLoadJsGzip: sum(firstLoadJs, (file) => file.gzipBytes),
    jsMaxChunk: Math.max(0, ...js.map((file) => file.bytes)),
    jsGzip: sum(js, (file) => file.gzipBytes),
    css: sum(
      files.filter((file) => file.path.endsWith(".css")),
      (file) => file.bytes
    ),
    total: sum(files, (file) => file.bytes),
  }
}

/** Every rule the written dist breaks, one line per finding; `[]` when it keeps them all. */
export function distViolations(
  files: readonly DistFile[],
  base: string
): string[] {
  const paths = new Set(files.map((file) => file.path))
  const found: string[] = []
  for (const file of files) {
    if (GEIST.test(file.path))
      found.push(`${file.path}: its name matches ${GEIST}`)
    if (GEIST.test(file.text))
      found.push(`${file.path}: its text matches ${GEIST}`)
    if (WOFF_FILE.test(file.path))
      found.push(`${file.path}: a .woff file (the build ships woff2 only)`)
    if (!file.path.endsWith(".css")) continue
    for (const [, , url] of file.text.matchAll(CSS_URL)) {
      if (url.startsWith("data:")) continue
      // Vite prints an asset url base-absolute; query and fragment name no file.
      const target = url.split(/[?#]/)[0]
      if (!(target.startsWith(base) && paths.has(target.slice(base.length))))
        found.push(`${file.path}: url(${url}) names no file of the dist`)
    }
  }
  const sizes = sizesOf(files, base)
  // Without this, a page the rule cannot read would pass the first-load budget at 0 B.
  if (sizes.firstLoadJs.length === 0)
    found.push(`${PAGE}: names no JS file of the dist`)
  for (const file of sizes.js) {
    if (file.bytes > DIST_JS_CHUNK_MAX_BYTES)
      found.push(
        `${file.path}: ${file.bytes} B, over the ${DIST_JS_CHUNK_MAX_BYTES} B JS chunk budget`
      )
  }
  if (sizes.firstLoadJsGzip > DIST_FIRST_LOAD_JS_GZIP_MAX_BYTES)
    found.push(
      `first-load JS gzip ${sizes.firstLoadJsGzip} B, over the ${DIST_FIRST_LOAD_JS_GZIP_MAX_BYTES} B budget`
    )
  if (sizes.jsGzip > DIST_JS_GZIP_MAX_BYTES)
    found.push(
      `JS gzip ${sizes.jsGzip} B, over the ${DIST_JS_GZIP_MAX_BYTES} B budget`
    )
  if (sizes.css > DIST_CSS_MAX_BYTES)
    found.push(`CSS ${sizes.css} B, over the ${DIST_CSS_MAX_BYTES} B budget`)
  if (sizes.total > DIST_TOTAL_MAX_BYTES)
    found.push(
      `dist ${sizes.total} B, over the ${DIST_TOTAL_MAX_BYTES} B budget`
    )
  return found
}

/** One line for the gate record: files, each size against its budget, woff and Geist. */
export function distSummary(files: readonly DistFile[], base: string): string {
  const sizes = sizesOf(files, base)
  const woff = files.filter((file) => WOFF_FILE.test(file.path))
  const geist = files.filter(
    (file) => GEIST.test(file.path) || GEIST.test(file.text)
  )
  return (
    `dist rules: ${files.length} files, ` +
    `${sizes.total} B of ${DIST_TOTAL_MAX_BYTES}, ` +
    `JS max chunk ${sizes.jsMaxChunk} B of ${DIST_JS_CHUNK_MAX_BYTES}, ` +
    `first-load JS gzip ${sizes.firstLoadJsGzip} B of ${DIST_FIRST_LOAD_JS_GZIP_MAX_BYTES}, ` +
    `JS gzip ${sizes.jsGzip} B of ${DIST_JS_GZIP_MAX_BYTES}, ` +
    `CSS ${sizes.css} B of ${DIST_CSS_MAX_BYTES}, ` +
    `woff ${woff.length}, geist ${geist.length}`
  )
}
