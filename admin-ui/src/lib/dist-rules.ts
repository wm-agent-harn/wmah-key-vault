// Rules for the build output, as pure string work: vite.config.ts hands over the bundle's
// CSS and the files written to outDir (the app project typechecks against `vite/client`
// only, so nothing here reads disk).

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
export const GEIST = /geist/i

// `url(…)` in CSS, quoted or not; group 2 is the reference.
const CSS_URL = /url\(\s*(["']?)([^"')]+)\1\s*\)/g

/** A file the build wrote, as the rules read it. */
export interface DistFile {
  /** Relative to outDir, `/`-separated. */
  path: string
  bytes: number
  /** Decoded as UTF-8: in a binary file the ASCII runs survive, as `grep` sees them. */
  text: string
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
  return found
}

/** One line for the gate record: files, the largest JS chunk, CSS bytes, woff and Geist. */
export function distSummary(files: readonly DistFile[]): string {
  const js = files.filter((file) => file.path.endsWith(".js"))
  const css = files.filter((file) => file.path.endsWith(".css"))
  const woff = files.filter((file) => WOFF_FILE.test(file.path))
  const geist = files.filter(
    (file) => GEIST.test(file.path) || GEIST.test(file.text)
  )
  return (
    `dist rules: ${files.length} files, JS max chunk ` +
    `${Math.max(0, ...js.map((file) => file.bytes))} B, CSS ` +
    `${css.reduce((sum, file) => sum + file.bytes, 0)} B, ` +
    `woff ${woff.length}, geist ${geist.length}`
  )
}
