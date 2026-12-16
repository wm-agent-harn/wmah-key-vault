import { readdirSync, readFileSync } from "node:fs"
import { join, relative, resolve, sep } from "node:path"
import { gzipSync } from "node:zlib"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig, type Plugin, type ResolvedConfig } from "vite"

import { API_PREFIX, AUTH_PREFIX, BASE_PATH } from "./src/lib/constants.ts"
import {
  distSummary,
  distViolations,
  FONT_FILE,
  stripWoffSources,
  WOFF_FILE,
  type DistFile,
} from "./src/lib/dist-rules.ts"

// `npm run dev` only: where the dev server forwards API and sign-in requests — a running
// `python -m wm_runtime_vault.admin`, e.g. http://127.0.0.1:<WMAH_VAULT_ADMIN_PORT>.
// Unset, the dev server serves the UI alone.
const DEV_BACKEND_ENV = "WMAH_VAULT_ADMIN_DEV_BACKEND"
const devBackend = process.env[DEV_BACKEND_ENV]

// Fontsource lists a woff fallback after every woff2 source. Every browser Vite's build
// target covers reads woff2, so the woff files only added 3.2 MB to the dist and 24 kB of
// sources to the render-blocking CSS (#112). The sources go in a transform that runs after
// Vite's own CSS one, when Tailwind has inlined the @fontsource imports, and before the file
// is named by its content's hash: browsers keep it by that name (config.py UI_HASHED_*), so
// what it holds must not change after. The woff files themselves are in the output by then.
function woff2Only(): Plugin {
  return {
    name: "woff2-only",
    apply: "build",
    transform: {
      filter: { id: /\.css$/ },
      handler: (css) => ({ code: stripWoffSources(css), map: null }),
    },
    generateBundle(_options, bundle) {
      for (const name of Object.keys(bundle))
        if (WOFF_FILE.test(name)) delete bundle[name]
    },
  }
}

// Checks the files actually written — public/ copies included — so the build, and the e2e
// lane that runs it, fail on Geist, a woff file, a CSS url() without its file or a size
// over its budget (#112).
function distRules(): Plugin {
  let config: ResolvedConfig
  let written = false
  return {
    name: "dist-rules",
    apply: "build",
    configResolved(resolved) {
      config = resolved
    },
    buildStart() {
      written = false
    },
    writeBundle() {
      written = true
    },
    closeBundle(error) {
      // A failed build still calls closeBundle, and not always with the error, so only a
      // build that reached writeBundle is checked; its own failure stays the one reported.
      if (error || !written) return
      const outDir = resolve(config.root, config.build.outDir)
      const files: DistFile[] = readdirSync(outDir, {
        recursive: true,
        withFileTypes: true,
      })
        .filter((entry) => entry.isFile())
        .map((entry) => {
          const file = join(entry.parentPath, entry.name)
          const content = readFileSync(file)
          return {
            path: relative(outDir, file).split(sep).join("/"),
            bytes: content.length,
            gzipBytes: gzipSync(content).length,
            text: content.toString("utf8"),
          }
        })
      const violations = distViolations(files, config.base)
      if (violations.length > 0)
        throw new Error(`dist rules failed:\n  ${violations.join("\n  ")}`)
      config.logger.info(distSummary(files, config.base))
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  // The backend serves the build at /vault-admin/ (WMAH_VAULT_ADMIN_UI_DIST).
  base: `${BASE_PATH}/`,
  plugins: [react(), tailwindcss(), woff2Only(), distRules()],
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "./src"),
    },
  },
  build: {
    // A font is never inlined as a base64 data URI: the 8 small woff2 slices that were
    // (31 kB of the CSS) came with it whether a screen used their unicode-range or not.
    // Other assets keep Vite's default.
    assetsInlineLimit: (file) => (FONT_FILE.test(file) ? false : undefined),
    // One 600 kB chunk crossed Vite's 500 kB warning (#112). React and the other
    // dependencies get their own chunks — cached across app-only releases — instead of
    // raising chunkSizeWarningLimit. Groups match in order: react first. Vendor takes only
    // what the first screen imports statically (`$initial`): a dependency reached through an
    // import() alone — the palette's (components/palette-dialog.tsx) — stays with that import.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "react",
              test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
            },
            {
              name: "vendor",
              test: /node_modules[\\/]/,
              tags: ["$initial"],
            },
          ],
        },
      },
    },
  },
  server: {
    proxy: devBackend
      ? {
          [API_PREFIX]: { target: devBackend },
          [AUTH_PREFIX]: { target: devBackend },
        }
      : undefined,
  },
})
