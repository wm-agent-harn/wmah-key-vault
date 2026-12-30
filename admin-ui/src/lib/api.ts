// The one way the UI talks to the backend.
//
// Two methods exist and no others: GET for reads, POST for every state change. The backend
// has no DELETE route and this client cannot send one — `Method` is the whole vocabulary.

import type {
  ActivateResult,
  AuditBuckets,
  AuditPage,
  AuditPathSeries,
  DeactivateResult,
  Inventory,
  Overview,
  RevealResult,
  SecretView,
  Session,
  WriteResult,
} from "@/lib/api-types"
import {
  AUDIT_BUCKETS_PATH,
  AUDIT_PATH,
  AUDIT_PATH_SERIES_PATH,
  CSRF_HEADER_NAME,
  INVENTORY_PATH,
  JSON_MEDIA_TYPE,
  LOGIN_PATH,
  LOGOUT_PATH,
  OVERVIEW_PATH,
  SECRETS_PATH,
  SESSION_PATH,
} from "@/lib/constants"
import { instantOfWallClock, wallClockOf } from "@/lib/format"

export type Method = "GET" | "POST"

// --- errors ---------------------------------------------------------------------------

// Codes the backend emits that the UI treats specially; anything else is described by
// its HTTP status.
export const MASTER_KEY_CODES = [
  "master_key_disabled",
  "master_key_unavailable",
] as const
export const NETWORK_ERROR_CODE = "network_error"

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly serverMessage: string
  readonly retryAfterSeconds: number | null

  constructor(
    status: number,
    code: string,
    serverMessage: string,
    retryAfterSeconds: number | null
  ) {
    super(`${status} ${code}`)
    this.name = "ApiError"
    this.status = status
    this.code = code
    this.serverMessage = serverMessage
    this.retryAfterSeconds = retryAfterSeconds
  }
}

export type ErrorKind =
  | "unauthenticated"
  | "invalid_credentials"
  | "csrf"
  | "permission"
  | "not_found"
  | "conflict"
  | "too_large"
  | "media_type"
  | "invalid"
  | "busy"
  | "master_key"
  | "unavailable"
  | "network"
  | "server"

export type ErrorDescription = {
  kind: ErrorKind
  title: string
  detail: string
  retryAfterSeconds: number | null
}

/** Retry-After as delta-seconds or an HTTP-date; null when absent or unreadable. */
export function parseRetryAfter(
  header: string | null,
  now: number
): number | null {
  if (header === null) return null
  const trimmed = header.trim()
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  const at = Date.parse(trimmed)
  if (Number.isNaN(at)) return null
  return Math.max(0, Math.ceil((at - now) / 1000))
}

function retryHint(seconds: number | null): string {
  return seconds === null
    ? "잠시 후 다시 시도하세요."
    : `${seconds}초 후 다시 시도하세요.`
}

/** What to tell the operator about a refused request. Pure: status and code in, text out. */
export function describeApiError(error: ApiError): ErrorDescription {
  const { status, code, retryAfterSeconds } = error
  const make = (
    kind: ErrorKind,
    title: string,
    detail: string
  ): ErrorDescription => ({
    kind,
    title,
    detail,
    retryAfterSeconds,
  })
  if (code === NETWORK_ERROR_CODE) {
    return make(
      "network",
      "서버에 연결할 수 없습니다",
      "접속 경로(공개 포트 또는 SSH 터널)와 관리 앱 프로세스를 확인하세요."
    )
  }
  switch (code) {
    case "unauthenticated":
      return make(
        "unauthenticated",
        "로그인이 필요합니다",
        "세션이 없거나 만료되었습니다."
      )
    case "invalid_credentials":
      return make(
        "invalid_credentials",
        "로그인 실패",
        "운영자 이름 또는 비밀번호가 틀렸습니다."
      )
    case "csrf_token_invalid":
      return make(
        "csrf",
        "보안 토큰이 맞지 않아 요청이 거부되었습니다",
        "세션을 다시 읽어 토큰을 갱신했습니다. 같은 작업을 다시 시도하세요."
      )
    case "redis_permission_denied":
      return make(
        "permission",
        "저장소 권한 거부",
        "저장소 계정이 이 작업을 허용하지 않습니다."
      )
    case "not_found":
      return make(
        "not_found",
        "찾을 수 없습니다",
        "그런 시크릿이나 버전이 없습니다."
      )
    case "version_conflict":
      return make(
        "conflict",
        "버전 충돌",
        "같은 버전이 이미 있습니다. 다시 시도하세요."
      )
    case "no_active_version":
      return make(
        "conflict",
        "이미 꺼져 있습니다",
        "이 경로에는 활성 버전이 없습니다. 화면을 새로고침하세요."
      )
    case "own_secret_refused":
      return make(
        "permission",
        "관리 앱 자신의 시크릿은 끌 수 없습니다",
        "끄면 다음 재시작에 앱이 기동하지 못하고, 이 화면으로는 다시 켤 수 없습니다."
      )
    case "unsupported_media_type":
      return make(
        "media_type",
        "지원하지 않는 요청 형식 (415)",
        `요청은 ${JSON_MEDIA_TYPE} 로 보내야 합니다. UI 버그이니 보고하세요.`
      )
    case "busy":
      return make(
        "busy",
        "로그인 확인이 몰려 있습니다",
        retryHint(retryAfterSeconds)
      )
    case "master_key_disabled":
      return make(
        "master_key",
        "마스터 키 없이 운영 중입니다",
        "이 배포는 마스터 키가 없어 쓰기·활성 전환·끄기·평문 보기가 꺼져 있습니다. 조회는 계속 됩니다."
      )
    case "master_key_unavailable":
      return make(
        "master_key",
        "마스터 키를 읽을 수 없습니다",
        "설정된 마스터 키를 불러오지 못해 쓰기·활성 전환·끄기·평문 보기가 거부되었습니다. 조회는 계속 됩니다."
      )
    case "redis_unavailable":
      return make(
        "unavailable",
        "저장소에 연결할 수 없습니다",
        "응답하는 저장소가 없습니다. " + retryHint(retryAfterSeconds)
      )
    case "audit_database_unavailable":
      return make(
        "unavailable",
        "감사 DB 에 연결할 수 없습니다",
        "다시 시도하세요. 계속되면 관리 앱 로그를 확인하세요."
      )
    case "audit_query_timeout":
      // Not a retry: the same query runs past the same limit again. The overview cannot be
      // narrowed, so the hint names the screen that can.
      return make(
        "unavailable",
        "감사 검색 시간 초과",
        "감사 화면에서 기간을 줄이거나 조건을 더하세요."
      )
    case "audit_unavailable":
      return make(
        "unavailable",
        "감사 기록 실패 — 값을 보여주지 않았습니다",
        "평문 보기를 감사에 기록하지 못해 아무것도 공개하지 않았습니다."
      )
    case "reason_invalid":
      return make(
        "invalid",
        "사유가 필요합니다",
        "평문 보기 사유를 입력하세요."
      )
    case "value_too_large":
    case "body_too_large":
      return make("too_large", "값이 너무 큽니다", error.serverMessage)
  }
  if (status === 413)
    return make("too_large", "요청이 너무 큽니다", error.serverMessage)
  if (status === 503)
    return make(
      "unavailable",
      "일시적으로 사용할 수 없습니다",
      retryHint(retryAfterSeconds)
    )
  if (status === 400 || status === 422) {
    return make("invalid", "입력이 거부되었습니다", error.serverMessage)
  }
  return make("server", `서버 오류 (${status})`, "서버 로그를 확인하세요.")
}

export type MasterKeyCode = (typeof MASTER_KEY_CODES)[number]

export type KeyBanner = {
  variant: "warning" | "destructive"
  title: string
  detail: string
}

/**
 * The shell's banner after a refusal for want of the master key — only for the codes in
 * MASTER_KEY_CODES, the ones the client reports through onMasterKeyUnavailable. Running
 * without the opt-in is a deployment's choice (warning); a configured key that fails to
 * load is a fault (destructive).
 */
export function keyBannerFrom(error: ApiError): KeyBanner {
  const { title, detail } = describeApiError(error)
  const code = error.code as MasterKeyCode
  switch (code) {
    case "master_key_disabled":
      return { variant: "warning", title, detail }
    case "master_key_unavailable":
      return { variant: "destructive", title, detail }
  }
}

// --- requests -------------------------------------------------------------------------

/** The fetch options for one request. Every non-GET carries the CSRF token. */
export function buildRequestInit(
  method: Method,
  options: { body?: unknown; csrf: string | null }
): RequestInit {
  const headers: Record<string, string> = { accept: JSON_MEDIA_TYPE }
  if (method !== "GET" && options.csrf !== null) {
    headers[CSRF_HEADER_NAME] = options.csrf
  }
  const init: RequestInit = {
    method,
    headers,
    credentials: "same-origin",
    cache: "no-store",
  }
  if (options.body !== undefined) {
    headers["content-type"] = JSON_MEDIA_TYPE
    init.body = JSON.stringify(options.body)
  }
  return init
}

export function secretApiPath(
  env: string,
  service: string,
  secretName: string,
  suffix = ""
): string {
  const segments = [env, service, secretName].map(encodeURIComponent).join("/")
  return `${SECRETS_PATH}/${segments}${suffix}`
}

export type AuditFilters = {
  env: string
  service: string
  path: string
  actor: string
  action: string
  operation: string
  result: string
  // Instants with an explicit offset (lib/audit-range.ts resolves them); "" = no bound.
  since: string
  until: string
  // 자동 읽기 숨김: runners' routine value reads set aside, as the backend defines them.
  hideRunnerReads: boolean
}

export const EMPTY_AUDIT_FILTERS: AuditFilters = {
  env: "",
  service: "",
  path: "",
  actor: "",
  action: "",
  operation: "",
  result: "",
  since: "",
  until: "",
  hideRunnerReads: false,
}

// A datetime-local value: `2026-12-03T09:14`, seconds optional.
const LOCAL_INPUT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/

/** A datetime-local value — a KST wall clock, like every time on screen — as an instant
 * with an explicit offset: the backend refuses a time without one. */
export function localInputToIso(value: string): string {
  const fields = LOCAL_INPUT.exec(value)
  if (fields === null) throw new RangeError("not a date and time")
  const [year, month, day, hour, minute, second] = fields
    .slice(1)
    .map((field) => Number(field ?? "0"))
  const instant = instantOfWallClock({ year, month, day, hour, minute, second })
  if (Number.isNaN(instant)) throw new RangeError("not a date and time")
  return new Date(instant).toISOString()
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0")
}

/** An instant as a datetime-local value (its KST wall clock, to the second) — the
 * inverse of localInputToIso. */
export function isoToLocalInput(iso: string): string {
  const epochMs = Date.parse(iso)
  if (Number.isNaN(epochMs)) throw new RangeError("not a date and time")
  const at = wallClockOf(epochMs)
  return (
    `${pad(at.year, 4)}-${pad(at.month)}-${pad(at.day)}` +
    `T${pad(at.hour)}:${pad(at.minute)}:${pad(at.second)}`
  )
}

const OFFSET_SUFFIX = /(Z|[+-]\d{2}:\d{2})$/

/** A date and time with an explicit offset: the only since/until the backend accepts. */
export function isOffsetInstant(value: string): boolean {
  return !Number.isNaN(Date.parse(value)) && OFFSET_SUFFIX.test(value)
}

/** An instant passed on as it is — refused here, not by the backend, when it is not a
 * date and time or carries no offset. */
function isoInstant(value: string): string {
  if (!isOffsetInstant(value)) {
    throw new RangeError("not an instant with an offset")
  }
  return value
}

/** The conditions and window both the search and its buckets send. */
function conditionParams(filters: AuditFilters): URLSearchParams {
  const params = new URLSearchParams()
  for (const name of [
    "env",
    "service",
    "path",
    "actor",
    "action",
    "operation",
    "result",
  ] as const) {
    const value = filters[name].trim()
    if (value) params.set(name, value)
  }
  if (filters.since) params.set("since", isoInstant(filters.since))
  if (filters.until) params.set("until", isoInstant(filters.until))
  // Off sends nothing: the backend's default, so every other screen's request is unchanged.
  if (filters.hideRunnerReads) params.set("hide_runner_reads", "1")
  return params
}

export function auditSearchParams(
  filters: AuditFilters,
  page: { limit: number; cursor: string | null }
): URLSearchParams {
  const params = conditionParams(filters)
  params.set("limit", String(page.limit))
  if (page.cursor !== null) params.set("cursor", page.cursor)
  return params
}

/** The histogram's query: the search's own conditions, over a window with both bounds. */
export function auditBucketsParams(
  filters: AuditFilters,
  bucketSeconds: number
): URLSearchParams {
  if (!filters.since || !filters.until) {
    throw new RangeError("a histogram needs both since and until")
  }
  const params = conditionParams(filters)
  params.set("bucket_seconds", String(bucketSeconds))
  return params
}

/** The path series' query: a window with both bounds and its step, no condition — every
 * path is counted. */
export function auditPathSeriesParams(
  window: { since: string; until: string },
  bucketSeconds: number
): URLSearchParams {
  if (!window.since || !window.until) {
    throw new RangeError("a path series needs both since and until")
  }
  return new URLSearchParams({
    since: isoInstant(window.since),
    until: isoInstant(window.until),
    bucket_seconds: String(bucketSeconds),
  })
}

export type ApiHooks = {
  csrf: () => string | null
  // A request came back 401 unauthenticated: the session is gone.
  onUnauthenticated: () => void
  // A state change came back 403 csrf_token_invalid: re-read the session for a fresh token.
  onCsrfRejected: () => Promise<void>
  // A keyed operation came back 503 because the master key is off or unreadable.
  onMasterKeyUnavailable: (error: ApiError) => void
}

async function errorFromResponse(response: Response): Promise<ApiError> {
  let code = `http_${response.status}`
  let message = response.statusText
  const text = await response.text()
  try {
    const body: unknown = JSON.parse(text)
    if (body && typeof body === "object") {
      const record = body as Record<string, unknown>
      if (typeof record.error === "string") code = record.error
      if (typeof record.message === "string") message = record.message
      else if (typeof record.detail === "string") message = record.detail
    }
  } catch (parseError) {
    // Not JSON (a proxy page, an empty body): the status alone describes it.
    if (!(parseError instanceof SyntaxError)) throw parseError
  }
  return new ApiError(
    response.status,
    code,
    message,
    parseRetryAfter(response.headers.get("retry-after"), Date.now())
  )
}

export class ApiClient {
  private readonly hooks: ApiHooks

  constructor(hooks: ApiHooks) {
    this.hooks = hooks
  }

  private async send<T>(
    method: Method,
    url: string,
    body?: unknown
  ): Promise<T> {
    let response: Response
    try {
      response = await fetch(
        url,
        buildRequestInit(method, { body, csrf: this.hooks.csrf() })
      )
    } catch (networkError) {
      if (!(networkError instanceof TypeError)) throw networkError
      throw new ApiError(0, NETWORK_ERROR_CODE, networkError.message, null)
    }
    if (!response.ok) {
      const error = await errorFromResponse(response)
      if (error.code === "unauthenticated") this.hooks.onUnauthenticated()
      if (error.code === "csrf_token_invalid") await this.hooks.onCsrfRejected()
      if ((MASTER_KEY_CODES as readonly string[]).includes(error.code)) {
        this.hooks.onMasterKeyUnavailable(error)
      }
      throw error
    }
    if (response.status === 204) return undefined as T
    return (await response.json()) as T
  }

  // --- auth ---

  signIn(user: string, password: string): Promise<Session> {
    return this.send("POST", LOGIN_PATH, { user, password })
  }

  readSession(): Promise<Session> {
    return this.send("GET", SESSION_PATH)
  }

  signOut(): Promise<void> {
    return this.send("POST", LOGOUT_PATH)
  }

  // --- reads (each one is recorded in the vault audit stream, except the audit search, its
  // buckets and the path series, which read PostgreSQL only) ---

  overview(): Promise<Overview> {
    return this.send("GET", OVERVIEW_PATH)
  }

  inventory(): Promise<Inventory> {
    return this.send("GET", INVENTORY_PATH)
  }

  secret(
    env: string,
    service: string,
    secretName: string
  ): Promise<SecretView> {
    return this.send("GET", secretApiPath(env, service, secretName))
  }

  audit(
    filters: AuditFilters,
    page: { limit: number; cursor: string | null }
  ): Promise<AuditPage> {
    return this.send("GET", `${AUDIT_PATH}?${auditSearchParams(filters, page)}`)
  }

  auditBuckets(
    filters: AuditFilters,
    bucketSeconds: number
  ): Promise<AuditBuckets> {
    return this.send(
      "GET",
      `${AUDIT_BUCKETS_PATH}?${auditBucketsParams(filters, bucketSeconds)}`
    )
  }

  auditPathSeries(
    window: { since: string; until: string },
    bucketSeconds: number
  ): Promise<AuditPathSeries> {
    return this.send(
      "GET",
      `${AUDIT_PATH_SERIES_PATH}?${auditPathSeriesParams(window, bucketSeconds)}`
    )
  }

  // --- state changes ---

  writeSecret(
    path: string,
    value: string,
    activate: boolean
  ): Promise<WriteResult> {
    return this.send("POST", SECRETS_PATH, { path, value, activate })
  }

  activate(
    env: string,
    service: string,
    secretName: string,
    version: string
  ): Promise<ActivateResult> {
    return this.send(
      "POST",
      secretApiPath(env, service, secretName, "/activate"),
      { version }
    )
  }

  deactivate(
    env: string,
    service: string,
    secretName: string
  ): Promise<DeactivateResult> {
    return this.send(
      "POST",
      secretApiPath(env, service, secretName, "/deactivate")
    )
  }

  reveal(
    env: string,
    service: string,
    secretName: string,
    version: string,
    reason: string
  ): Promise<RevealResult> {
    return this.send(
      "POST",
      secretApiPath(env, service, secretName, "/reveal"),
      {
        reason,
        version,
      }
    )
  }
}
