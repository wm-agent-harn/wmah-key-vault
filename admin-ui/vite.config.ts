import { resolve } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig, type Plugin } from "vite"

import { API_PREFIX, AUTH_PREFIX, BASE_PATH } from "./src/lib/constants.ts"
import { FONT_FILE, stripWoffSources, WOFF_FILE } from "./src/lib/dist-rules.ts"

// `npm run dev` only: where the dev server forwards API and sign-in requests — a running
// `python -m wm_runtime_vault.admin`, e.g. http://127.0.0.1:<WMAH_VAULT_ADMIN_PORT>.
// Unset, the dev server serves the UI alone.
const DEV_BACKEND_ENV = "WMAH_VAULT_ADMIN_DEV_BACKEND"
const devBackend = process.env[DEV_BACKEND_ENV]

// Fontsource lists a woff fallback after every woff2 source. Every browser Vite's build
// target covers reads woff2, so the woff files only added 3.2 MB to the dist and 24 kB of
// sources to the render-blocking CSS (#112). Runs on the output because Tailwind inlines
// the @fontsource imports itself, out of reach of a transform hook.
function woff2Only(): Plugin {
  return {
    name: "woff2-only",
    enforce: "post",
    generateBundle(_options, bundle) {
      for (const [name, file] of Object.entries(bundle)) {
        if (WOFF_FILE.test(name)) delete bundle[name]
        else if (file.type === "asset" && name.endsWith(".css"))
          file.source = stripWoffSources(
            typeof file.source === "string"
              ? file.source
              : new TextDecoder().decode(file.source)
          )
      }
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  // The backend serves the build at /vault-admin/ (WMAH_VAULT_ADMIN_UI_DIST).
  base: `${BASE_PATH}/`,
  plugins: [react(), tailwindcss(), woff2Only()],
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
    // raising chunkSizeWarningLimit. Groups match in order: react first.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "react",
              test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
            },
            { name: "vendor", test: /node_modules[\\/]/ },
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
