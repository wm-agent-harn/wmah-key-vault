// Rules for the build output, as pure string work: vite.config.ts hands over the bundle's
// CSS (the app project typechecks against `vite/client` only, so nothing here reads disk).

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
