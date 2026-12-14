import { resolve } from "node:path"
import { defineConfig } from "vitest/config"

// Unit tests on pure functions only; the browser lane is Playwright (e2e/).
export default defineConfig({
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "./src"),
    },
  },
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
    // Vitest blanks every stylesheet import; the source rules read index.css as raw text
    // (src/lib/source-rules.test.ts), so that one request is let through, unprocessed.
    css: { include: [/\/src\/index\.css\?raw$/] },
  },
})
