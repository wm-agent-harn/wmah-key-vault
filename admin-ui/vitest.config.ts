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
  },
})
