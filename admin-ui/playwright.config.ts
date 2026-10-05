import { defineConfig, devices } from "@playwright/test"

// The browser lane: real backend, real Redis, real PostgreSQL (e2e/global-setup.ts).
// One worker, in order — the specs measure the shared audit stream before and after each
// action, and a second worker's reads would land inside that window.
export default defineConfig({
  testDir: "./e2e",
  testMatch: "*.spec.ts",
  globalSetup: "./e2e/global-setup.ts",
  fullyParallel: false,
  workers: 1,
  forbidOnly: true,
  retries: 0,
  timeout: 60_000,
  reporter: [["list"]],
  use: {
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
})
