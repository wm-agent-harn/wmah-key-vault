// Rules for the build output, as pure string work: vite.config.ts hands over the bundle's
// CSS and the files written to outDir, gzipped there (the app project typechecks against
// `vite/client` only, so nothing here reads disk or compresses).

/** A font file. The build never inlines one into the CSS (`build.assetsInlineLimit`). */
export const FONT_FILE = /\.woff2?$/

/** A woff file. The build ships woff2 only. */
export const WOFF_FILE = /\.woff$/

// `, url(<file>) format("woff")`: the fallback Fontsource lists after each woff2 source.
// Read by its format: while the CSS is being built, the url is a placeholder for the file.
const WOFF_SOURCE =
  /,\s*url\(\s*(["']?)[^"')]+\1\s*\)\s*format\(\s*(["'])woff\2\s*\)/g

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

// The tags of PAGE that bring JS, and what one refers to. Vite writes the entry there as a
// script and every chunk the entry imports statically, however deep, as a modulepreload. An
// import() is not among them, not even one the first screen runs at once: that the browser
// fetches nothing else before it is asked to is checked in the browser (e2e/delivery.spec.ts).
const PAGE_JS_TAG = /<script\b[^>]*>|<link\b[^>]*\bmodulepreload\b[^>]*>/g
const TAG_REFERENCE = /\s(?:src|href)\s*=\s*["']?([^"'\s>]+)/

// Size budgets (#112), set on the bundle after the follow-ups: the build of bd28882 on
// 2026-12-08, measured + ≈ 3 % and rounded up to the kB; the CSS and whole-dist ones again
// on the Pretendard build (#135). A release that needs more raises the number here with its
// own measurement; the build fails until it does.

/** Any one JS chunk: Vite's default `build.chunkSizeWarningLimit`, not raised. Largest at
 * bd28882 (2026-12-08): the vendor chunk, 269602 B. */
export const DIST_JS_CHUNK_MAX_BYTES = 500_000

/** The JS index.html names, gzipped, summed — fetched before the first screen: 179156 B on
 * 2026-12-17, once the path search loads on first open. The limit is the one set at
 * bd28882, when all the JS (190665 B) was fetched first; the rest is room for the screens. */
export const DIST_FIRST_LOAD_JS_GZIP_MAX_BYTES = 197_000

/** Every JS chunk gzipped, summed, the ones fetched on demand included: 196578 B on
 * 2026-12-17. Splitting a chunk off lowers the first load and raises this a little. */
export const DIST_JS_GZIP_MAX_BYTES = 203_000

/** Every CSS file: 227938 B at bd28882 (2026-12-08); 136569 B once the app draws in
 * Pretendard (#135, 2026-12-27), its 92 @font-face rules in place of Plex Sans KR's 282.
 * The limit is the build of 4134a55 (#135, 2026-12-27), 137486 B, + ≈ 3 %. */
export const DIST_CSS_MAX_BYTES = 142_000

/** Every file written to outDir, fonts and public/ copies included: 4435741 B at bd28882
 * (2026-12-08); 3827909 B in 110 files with Pretendard (#135, 2026-12-27), whose 92 woff2
 * files replace Plex Sans KR's 282. The limit is the build of 4134a55 (#135, 2026-12-27),
 * 3827630 B in 110 files, + ≈ 3 %. */
export const DIST_TOTAL_MAX_BYTES = 3_943_000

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

/** What each JS tag of PAGE refers to, as written there; "" for a script written inline. */
export function pageJs(files: readonly DistFile[]): string[] {
  const page = files.find((file) => file.path === PAGE)?.text ?? ""
  return [...page.matchAll(PAGE_JS_TAG)].map(
    ([tag]) => tag.match(TAG_REFERENCE)?.[1] ?? ""
  )
}

// What the budgets read.
function sizesOf(files: readonly DistFile[], base: string) {
  const js = files.filter((file) => file.path.endsWith(".js"))
  const named = pageJs(files)
  const firstLoadJs = js.filter((file) => named.includes(base + file.path))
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
  // JS the budget cannot count: without these two, it would pass at less than is fetched.
  if (sizes.firstLoadJs.length === 0) found.push(`${PAGE}: names no JS file`)
  for (const url of pageJs(files)) {
    if (!sizes.js.some((file) => base + file.path === url))
      found.push(`${PAGE}: its JS "${url}" is no .js file of the dist`)
  }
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
