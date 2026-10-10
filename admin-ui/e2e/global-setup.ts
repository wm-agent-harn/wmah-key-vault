// Builds the UI, starts Redis, PostgreSQL and two backends serving that build, and hands
// the lane to the workers through LANE_STATE_ENV. Refuses to start on any missing piece —
// the skip, when there is one, is `npm run e2e`'s decision (run-lane.ts), never this one's.

import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import {
  installDevMasterKey,
  operatorsLine,
  removeContainer,
  removeFile,
  startBackend,
  startPostgres,
  startRedis,
  stopBackend,
  type Backend,
} from "./infra.ts"
import {
  KEYLESS_COOKIE_SECURE,
  KEYLESS_LOGIN_MAX_FAILURES,
  LANE_STATE_ENV,
  laneProblems,
  migrationDir,
  UI_ROOT,
  type LaneState,
} from "./lane.ts"

export default async function globalSetup(): Promise<() => Promise<void>> {
  const problems = await laneProblems()
  if (problems.length > 0)
    throw new Error(`the admin-ui e2e lane cannot run: ${problems.join("; ")}`)

  // The lane tests the build the backend serves, so it is rebuilt from the sources first.
  execFileSync("npm", ["run", "build"], { cwd: UI_ROOT, stdio: "inherit" })

  // Absolute, whatever TMPDIR says: the throwaway HOME (and so the dev master key) lives
  // here, and the backends run from another cwd — a relative TMPDIR made the key path
  // resolve elsewhere, so every keyed request answered 503 master_key_unavailable.
  const workDir = mkdtempSync(join(resolve(tmpdir()), "wmah-admin-ui-e2e-"))
  console.log(`admin-ui e2e: work dir (backend logs) ${workDir}`)
  const containers: string[] = []
  const backends: Backend[] = []
  const keyFiles: string[] = []
  // The logs stay for diagnosis; the throwaway master key does not outlive the lane.
  const teardown = async () => {
    for (const backend of backends) await stopBackend(backend)
    for (const container of containers) removeContainer(container)
    for (const keyFile of keyFiles) removeFile(keyFile)
  }
  try {
    const operators = operatorsLine()
    const redis = await startRedis(workDir)
    containers.push(redis.container)
    const postgres = await startPostgres(migrationDir())
    containers.push(postgres.container)

    const keyedHome = join(workDir, "home-keyed")
    keyFiles.push(installDevMasterKey(keyedHome))
    const keyed = await startBackend({
      name: "keyed",
      workDir,
      home: keyedHome,
      redisUrl: redis.urls.admin,
      dsn: postgres.dsn,
      operators,
      devKey: true,
    })
    backends.push(keyed)

    // No master-key opt-in at all: reads work, keyed operations answer 503. And the
    // session cookie carries Secure, as on the public port (lane.ts).
    const keylessHome = join(workDir, "home-keyless")
    mkdirSync(keylessHome)
    const keyless = await startBackend({
      name: "keyless",
      workDir,
      home: keylessHome,
      redisUrl: redis.urls.admin,
      dsn: postgres.dsn,
      operators,
      devKey: false,
      extraEnv: {
        WMAH_VAULT_ADMIN_LOGIN_MAX_FAILURES_PER_ACCOUNT: String(
          KEYLESS_LOGIN_MAX_FAILURES
        ),
        WMAH_VAULT_ADMIN_COOKIE_SECURE: KEYLESS_COOKIE_SECURE ? "1" : "0",
      },
    })
    backends.push(keyless)

    const state: LaneState = {
      keyedUrl: keyed.url,
      keylessUrl: keyless.url,
      redisRootUrl: redis.urls.root,
      pgContainer: postgres.container,
    }
    process.env[LANE_STATE_ENV] = JSON.stringify(state)
  } catch (error) {
    await teardown()
    throw error
  }
  return teardown
}
