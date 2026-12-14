// Docker Redis, docker PostgreSQL and the backend processes behind the lane.

import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { createClient } from "redis"

import { SESSION_PATH } from "../src/lib/constants.ts"
import {
  AUDIT_STATEMENT_TIMEOUT_MS,
  BACKEND_START_TIMEOUT_MS,
  FLYWAY_IMAGE,
  FLYWAY_TIMEOUT_MS,
  KEY_PREFIX,
  OPERATORS,
  PG_APP_PASSWORD,
  PG_APP_ROLE,
  PG_DATABASE,
  PG_SUPERUSER_PASSWORD,
  POLL_INTERVAL_MS,
  POSTGRES_IMAGE,
  READY_TIMEOUT_MS,
  REDIS_IMAGE,
  REDIS_PASSWORDS,
  REPO_ROOT,
  SESSION_KEY,
  STREAM_KEY,
  UI_DIST,
  uvCacheDir,
} from "./lane.ts"
import { seedSql } from "./seed.ts"

const CONTAINER_LABEL = "wmah-admin-ui-e2e=1"

export function docker(
  args: string[],
  options: { input?: string; timeout?: number } = {}
): string {
  return execFileSync("docker", args, {
    encoding: "utf-8",
    input: options.input,
    timeout: options.timeout,
    stdio: ["pipe", "pipe", "pipe"],
  }).trim()
}

/** Thrown from a readiness probe when waiting longer cannot help (the process died). */
class ProbeFatal extends Error {}

/** Poll until `probe` is true. A probe that throws is "not ready yet" — the service is
 * still starting — and the last such error is reported if the deadline passes. */
async function waitUntil(
  what: string,
  timeoutMs: number,
  probe: () => Promise<boolean>
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown = null
  for (;;) {
    try {
      if (await probe()) return
    } catch (error) {
      if (error instanceof ProbeFatal) throw error
      lastError = error
    }
    if (Date.now() > deadline) {
      const cause = lastError instanceof Error ? `: ${lastError.message}` : ""
      throw new Error(`${what} did not become ready in ${timeoutMs} ms${cause}`)
    }
    await sleep(POLL_INTERVAL_MS)
  }
}

function publishedPort(container: string, port: number): string {
  return docker(["port", container, `${port}/tcp`])
    .split("\n")[0]
    .split(":")
    .pop() as string
}

function containerIp(container: string): string {
  const ip = docker([
    "inspect",
    "-f",
    "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
    container,
  ])
  if (!ip) throw new Error("the PostgreSQL container has no bridge IP")
  return ip
}

// --- Redis --------------------------------------------------------------------------------

export type RedisLane = {
  container: string
  urls: { root: string; admin: string }
}

export async function startRedis(workDir: string): Promise<RedisLane> {
  // A directory of its own, world-readable: it is bind-mounted, and the redis user in the
  // container is not this uid.
  const confDir = join(workDir, "redis-conf")
  mkdirSync(confDir)
  chmodSync(confDir, 0o755)
  writeFileSync(
    join(confDir, "redis.conf"),
    [
      "port 6379",
      "bind 0.0.0.0",
      "protected-mode no",
      "aclfile /usr/local/etc/redis/users.acl",
    ].join("\n"),
    { mode: 0o644 }
  )
  writeFileSync(
    join(confDir, "users.acl"),
    [
      "user default off",
      `user rv_root on >${REDIS_PASSWORDS.root} ~* &* +@all`,
      // The app's account: its vault keys and the audit stream, and ROLE for master selection.
      `user rv_admin on >${REDIS_PASSWORDS.admin} ~${KEY_PREFIX}:runtime_vault:* ~${STREAM_KEY} +@all`,
    ].join("\n"),
    { mode: 0o644 }
  )
  const container = docker([
    "run",
    "--rm",
    "-d",
    "--label",
    CONTAINER_LABEL,
    "-p",
    "127.0.0.1::6379",
    "-v",
    `${confDir}:/usr/local/etc/redis:ro`,
    REDIS_IMAGE,
    "redis-server",
    "/usr/local/etc/redis/redis.conf",
  ])
  const port = publishedPort(container, 6379)
  const urls = {
    root: `redis://rv_root:${REDIS_PASSWORDS.root}@127.0.0.1:${port}/0`,
    admin: `redis://rv_admin:${REDIS_PASSWORDS.admin}@127.0.0.1:${port}/0`,
  }
  await waitUntil("Redis", READY_TIMEOUT_MS, async () => {
    const client = createClient({ url: urls.root })
    // node-redis also emits each connection failure as an event; connect() rejects with the
    // same failure, which waitUntil records — the listener only keeps it from being fatal.
    client.on("error", () => undefined)
    try {
      await client.connect()
      return (await client.ping()) === "PONG"
    } finally {
      if (client.isOpen) await client.close()
    }
  })
  return { container, urls }
}

// --- PostgreSQL ---------------------------------------------------------------------------

export type PostgresLane = { container: string; dsn: string }

// psql as the superuser on the lane's database, stopping at the first error.
function psqlArgs(container: string): string[] {
  return [
    "exec",
    "-i",
    container,
    "psql",
    "-U",
    "postgres",
    "-d",
    PG_DATABASE,
    "-v",
    "ON_ERROR_STOP=1",
  ]
}

export function psql(container: string, sql: string): string {
  return docker([...psqlArgs(container), "-tA"], {
    input: sql,
  })
}

/** A psql session that stays open, reading statements from its stdin as they are written —
 * for a transaction that must outlive one statement (fixtures.ts auditLock). */
export function psqlSession(container: string): ChildProcess {
  return spawn("docker", [...psqlArgs(container), "-q"], {
    stdio: ["pipe", "ignore", "pipe"],
  })
}

export async function startPostgres(migrations: string): Promise<PostgresLane> {
  const container = docker([
    "run",
    "--rm",
    "-d",
    "--label",
    CONTAINER_LABEL,
    "-e",
    `POSTGRES_PASSWORD=${PG_SUPERUSER_PASSWORD}`,
    "-e",
    `POSTGRES_DB=${PG_DATABASE}`,
    "-p",
    "127.0.0.1::5432",
    POSTGRES_IMAGE,
  ])
  await waitUntil(
    "PostgreSQL",
    READY_TIMEOUT_MS,
    async () => psql(container, "select 1") === "1"
  )
  execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "-v",
      `${migrations}:/flyway/sql:ro`,
      FLYWAY_IMAGE,
      "-locations=filesystem:/flyway/sql",
      `-url=jdbc:postgresql://${containerIp(container)}:5432/${PG_DATABASE}`,
      "-user=postgres",
      `-password=${PG_SUPERUSER_PASSWORD}`,
      "migrate",
    ],
    { stdio: ["ignore", "pipe", "pipe"], timeout: FLYWAY_TIMEOUT_MS }
  )
  const hasReason = psql(
    container,
    "select count(*) from information_schema.columns where table_schema = 'vault_audit' " +
      "and table_name = 'audit_events' and column_name = 'reason'"
  )
  if (hasReason !== "1") {
    throw new Error(
      `the migrations at ${migrations} predate the reason column (wmah-data V042)`
    )
  }
  // As in production, the app's role owns vault_audit; its reads are read-only by the
  // app's own transactions, not by a missing privilege.
  psql(
    container,
    `create role ${PG_APP_ROLE} login password '${PG_APP_PASSWORD}';
     alter schema vault_audit owner to ${PG_APP_ROLE};
     alter table vault_audit.audit_events owner to ${PG_APP_ROLE};
     alter table vault_audit.sink_checkpoint owner to ${PG_APP_ROLE};`
  )
  psql(container, seedSql())
  const port = publishedPort(container, 5432)
  return {
    container,
    dsn: `postgresql://${PG_APP_ROLE}:${PG_APP_PASSWORD}@127.0.0.1:${port}/${PG_DATABASE}`,
  }
}

// --- the backend ----------------------------------------------------------------------------

// Every variable the admin app reads (config.py) plus the Redis URL: cleared from the
// inherited environment so a developer's own settings cannot leak into the lane. That
// includes the retired sign-in limits (kv#80, kv#86): the app reads them only to refuse to
// start, so one left in a developer's shell would stop the lane.
const BACKEND_ENV_NAMES = [
  "WMAH_VAULT_ADMIN_PORT",
  "WMAH_VAULT_ADMIN_REDIS_KEY_PREFIX",
  "WMAH_VAULT_ADMIN_OPERATORS",
  "WMAH_VAULT_ADMIN_SESSION_KEY",
  "WMAH_VAULT_ADMIN_SESSION_TTL_SECONDS",
  "WMAH_VAULT_ADMIN_DATABASE_URL",
  "WMAH_VAULT_ADMIN_MASTER_KEY_FILE",
  "WMAH_VAULT_ADMIN_DEV_KEY",
  "WMAH_VAULT_ADMIN_UI_DIST",
  "WMAH_VAULT_ADMIN_COOKIE_SECURE",
  "WMAH_VAULT_ADMIN_LOGIN_MAX_FAILURES_PER_ACCOUNT",
  "WMAH_VAULT_ADMIN_LOGIN_MAX_FAILURES_GLOBAL",
  "WMAH_VAULT_ADMIN_LOGIN_WINDOW_SECONDS",
  "WMAH_VAULT_ADMIN_AUDIT_STATEMENT_TIMEOUT_MS",
  "WM_RUNTIME_VAULT_REDIS_URL",
]

function uvRun(args: string[], env: NodeJS.ProcessEnv, input?: string): string {
  return execFileSync("uv", ["run", "--extra", "admin", ...args], {
    cwd: REPO_ROOT,
    env,
    input,
    encoding: "utf-8",
    stdio: ["pipe", "pipe", "pipe"],
  }).trim()
}

/** WMAH_VAULT_ADMIN_OPERATORS for the lane's operators, issued by the backend's own CLI. */
export function operatorsLine(): string {
  return Object.entries(OPERATORS)
    .map(([user, password]) =>
      uvRun(
        ["python", "-m", "wm_runtime_vault.admin.credential", user],
        process.env,
        `${password}\n`
      )
    )
    .join(";")
}

/**
 * `wmah-secret write --activate` with a chosen version name, as bob, under the keyed
 * backend's dev master key — the app itself names every version `rv_<UTC time>`, so this
 * is how two paths get a version of the same name.
 */
export function cliWrite(
  lane: { redisRootUrl: string; keyedHome: string },
  path: string,
  version: string,
  value: string
): void {
  uvRun(
    [
      "wmah-secret",
      "--dev-key",
      "--redis-key-prefix",
      KEY_PREFIX,
      "--actor",
      "bob",
      "write",
      path,
      "--version",
      version,
      "--value-stdin",
      "--activate",
    ],
    {
      ...process.env,
      HOME: lane.keyedHome,
      UV_CACHE_DIR: uvCacheDir(),
      WM_RUNTIME_VAULT_REDIS_URL: lane.redisRootUrl,
    },
    value
  )
}

/** A throwaway 32-byte master key at the dev-key path under `home`; returns its file. */
export function installDevMasterKey(home: string): string {
  const keyDir = join(home, ".wmah-key-vault")
  mkdirSync(keyDir, { recursive: true, mode: 0o700 })
  const keyFile = join(keyDir, "master.key")
  writeFileSync(keyFile, crypto.getRandomValues(new Uint8Array(32)), {
    mode: 0o600,
  })
  return keyFile
}

export function removeFile(file: string): void {
  rmSync(file, { force: true })
}

async function freePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const server = createServer()
    server.unref()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      server.close(() => {
        if (address && typeof address === "object") resolvePort(address.port)
        else reject(new Error("no ephemeral port"))
      })
    })
  })
}

export type Backend = { url: string; process: ChildProcess; log: string }

export async function startBackend(options: {
  name: string
  workDir: string
  home: string
  redisUrl: string
  dsn: string
  operators: string
  devKey: boolean
  extraEnv?: Record<string, string>
}): Promise<Backend> {
  const port = await freePort()
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const name of BACKEND_ENV_NAMES) delete env[name]
  Object.assign(env, {
    // HOME moves so the dev-key opt-in finds this lane's throwaway key; uv's cache stays put.
    HOME: options.home,
    UV_CACHE_DIR: uvCacheDir(),
    WMAH_VAULT_ADMIN_PORT: String(port),
    WMAH_VAULT_ADMIN_REDIS_KEY_PREFIX: KEY_PREFIX,
    WMAH_VAULT_ADMIN_OPERATORS: options.operators,
    WMAH_VAULT_ADMIN_SESSION_KEY: SESSION_KEY,
    WMAH_VAULT_ADMIN_DATABASE_URL: options.dsn,
    WMAH_VAULT_ADMIN_UI_DIST: UI_DIST,
    WMAH_VAULT_ADMIN_AUDIT_STATEMENT_TIMEOUT_MS: String(
      AUDIT_STATEMENT_TIMEOUT_MS
    ),
    WM_RUNTIME_VAULT_REDIS_URL: options.redisUrl,
    ...(options.devKey ? { WMAH_VAULT_ADMIN_DEV_KEY: "1" } : {}),
    ...options.extraEnv,
  })
  const log = join(options.workDir, `backend-${options.name}.log`)
  const logFd = openSync(log, "w")
  const child = spawn(
    "uv",
    ["run", "--extra", "admin", "python", "-m", "wm_runtime_vault.admin"],
    {
      cwd: REPO_ROOT,
      env,
      // Its own process group, so teardown stops uv and the python it started together.
      detached: true,
      stdio: ["ignore", logFd, logFd],
    }
  )
  closeSync(logFd)
  const url = `http://127.0.0.1:${port}`
  try {
    await waitUntil(
      `the ${options.name} backend`,
      BACKEND_START_TIMEOUT_MS,
      async () => {
        if (child.exitCode !== null) {
          throw new ProbeFatal(
            `the ${options.name} backend exited (${child.exitCode}):\n${readFileSync(log, "utf-8")}`
          )
        }
        return (await fetch(`${url}${SESSION_PATH}`)).status === 401
      }
    )
  } catch (error) {
    await stopBackend({ url, process: child, log })
    throw error
  }
  return { url, process: child, log }
}

export async function stopBackend(backend: Backend): Promise<void> {
  const child = backend.process
  if (child.exitCode !== null || child.pid === undefined) return
  const exited = new Promise<void>((resolveExit) =>
    child.once("exit", () => resolveExit())
  )
  process.kill(-child.pid, "SIGTERM")
  await exited
}

export function removeContainer(container: string): void {
  docker(["rm", "-f", "-v", container])
}
