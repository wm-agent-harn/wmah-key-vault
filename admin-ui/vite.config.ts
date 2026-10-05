import { resolve } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

import { API_PREFIX, AUTH_PREFIX, BASE_PATH } from "./src/lib/constants.ts"

// `npm run dev` only: where the dev server forwards API and sign-in requests — a running
// `python -m wm_runtime_vault.admin`, e.g. http://127.0.0.1:<WMAH_VAULT_ADMIN_PORT>.
// Unset, the dev server serves the UI alone.
const DEV_BACKEND_ENV = "WMAH_VAULT_ADMIN_DEV_BACKEND"
const devBackend = process.env[DEV_BACKEND_ENV]

// https://vite.dev/config/
export default defineConfig({
  // The backend serves the build at /vault-admin/ (WMAH_VAULT_ADMIN_UI_DIST).
  base: `${BASE_PATH}/`,
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "./src"),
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
