// `npm run e2e [-- <playwright args>]`: run the browser lane, or report why it cannot run.
//
// Without WMAH_REQUIRE_E2E=1 a lane that cannot run (no docker, browser, uv or migrations)
// is reported as SKIPPED and exits 0 — the same quiet signal as a pytest skip, which is why
// the flag exists. With the flag it exits 1. Invoking `playwright test` directly skips this
// gate: global setup then refuses to start on the same problems, always.

import { spawnSync } from "node:child_process"

import { laneProblems, laneRequired, REQUIRE_E2E_ENV, UI_ROOT } from "./lane.ts"

const required = laneRequired()
const problems = await laneProblems()
if (problems.length > 0) {
  const reason = problems.join("; ")
  if (required) {
    console.error(`admin-ui e2e: ${REQUIRE_E2E_ENV}=1, but ${reason}`)
    process.exit(1)
  }
  console.log(
    `admin-ui e2e: SKIPPED — ${reason} (set ${REQUIRE_E2E_ENV}=1 to fail instead)`
  )
  process.exit(0)
}

const result = spawnSync(
  "npx",
  ["playwright", "test", ...process.argv.slice(2)],
  {
    cwd: UI_ROOT,
    stdio: "inherit",
  }
)
if (result.error) throw result.error
process.exit(result.status ?? 1)
