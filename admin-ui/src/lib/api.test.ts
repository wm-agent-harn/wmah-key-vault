import { describe, expect, it } from "vitest"

import {
  ApiError,
  auditBucketsParams,
  auditPathSeriesParams,
  auditSearchParams,
  buildRequestInit,
  describeApiError,
  EMPTY_AUDIT_FILTERS,
  isoToLocalInput,
  keyBannerFrom,
  localInputToIso,
  NETWORK_ERROR_CODE,
  parseRetryAfter,
  secretApiPath,
  type ErrorKind,
} from "@/lib/api"
import { presetOf, resolvePreset } from "@/lib/audit-range"
import {
  CSRF_HEADER_NAME,
  DISPLAY_TIME_ZONE,
  JSON_MEDIA_TYPE,
  LEDGER_SERIES_PRESET,
  SECRETS_PATH,
} from "@/lib/constants"

function described(
  status: number,
  code: string,
  retryAfter: number | null = null
) {
  return describeApiError(new ApiError(status, code, "server text", retryAfter))
}

describe("describeApiError", () => {
  // Every {status, error} pair the backend emits (src/wm_runtime_vault/admin/app.py).
  const emitted: [number, string, ErrorKind][] = [
    [400, "host_not_allowed", "invalid"],
    [400, "invalid_request", "invalid"],
    [400, "reason_invalid", "invalid"],
    [400, "invalid_time", "invalid"],
    [400, "invalid_filter", "invalid"],
    [400, "invalid_cursor", "invalid"],
    [400, "invalid_input", "invalid"],
    [400, "invalid_path", "invalid"],
    [400, "invalid_version", "invalid"],
    [400, "value_required", "invalid"],
    [400, "value_not_text", "invalid"],
    [401, "unauthenticated", "unauthenticated"],
    [401, "invalid_credentials", "invalid_credentials"],
    [403, "csrf_token_invalid", "csrf"],
    [403, "redis_permission_denied", "permission"],
    [404, "not_found", "not_found"],
    [409, "version_conflict", "conflict"],
    [409, "no_active_version", "conflict"],
    [403, "own_secret_refused", "permission"],
    [413, "body_too_large", "too_large"],
    [413, "value_too_large", "too_large"],
    [413, "http_413", "too_large"],
    [415, "unsupported_media_type", "media_type"],
    [422, "invalid_request", "invalid"],
    [500, "internal_error", "server"],
    [500, "vault_record_unreadable", "server"],
    [503, "busy", "busy"],
    [503, "master_key_disabled", "master_key"],
    [503, "master_key_unavailable", "master_key"],
    [503, "redis_unavailable", "unavailable"],
    [503, "audit_database_unavailable", "unavailable"],
    [503, "audit_query_timeout", "unavailable"],
    [503, "audit_unavailable", "unavailable"],
  ]

  it.each(emitted)("%i %s is described as %s", (status, code, kind) => {
    const description = described(status, code)
    expect(description.kind).toBe(kind)
    expect(description.title).not.toBe("")
    expect(description.detail).not.toBe("")
  })

  it("tells the operator to retry after a CSRF refusal", () => {
    expect(described(403, "csrf_token_invalid").detail).toContain("다시 시도")
  })

  it("carries Retry-After into the busy message", () => {
    expect(described(503, "busy", 37).detail).toContain("37초")
    expect(described(503, "busy", 37).retryAfterSeconds).toBe(37)
  })

  it("says reads keep working when the master key is off or unreadable", () => {
    expect(described(503, "master_key_disabled").detail).toContain(
      "조회는 계속"
    )
    expect(described(503, "master_key_unavailable").detail).toContain(
      "조회는 계속"
    )
  })

  it("tells the operator to narrow a timed-out audit query, not to retry it", () => {
    const detail = described(503, "audit_query_timeout").detail
    // The overview shows the same message and cannot be narrowed: it names the screen that can.
    expect(detail).toContain("감사 화면에서 기간을 줄이")
    expect(detail).not.toContain("잠시 후")
  })

  it("names the media type a 415 wants", () => {
    expect(described(415, "unsupported_media_type").detail).toContain(
      JSON_MEDIA_TYPE
    )
  })

  it("describes a network failure apart from any status", () => {
    expect(described(0, NETWORK_ERROR_CODE).kind).toBe("network")
  })

  it("falls back to the status for a code it does not know", () => {
    expect(described(503, "something_new").kind).toBe("unavailable")
    expect(described(418, "something_new").kind).toBe("server")
  })
})

describe("keyBannerFrom", () => {
  // A deployment without the opt-in is a choice; a configured key that fails to load is
  // a fault. The text is describeApiError's, so the banner and the ErrorAlert agree.
  it.each([
    ["master_key_disabled", "warning", "마스터 키 없이 운영 중입니다"],
    ["master_key_unavailable", "destructive", "마스터 키를 읽을 수 없습니다"],
  ] as const)("%s is a %s banner", (code, variant, title) => {
    const error = new ApiError(503, code, "server text", null)
    const banner = keyBannerFrom(error)
    expect(banner.variant).toBe(variant)
    expect(banner.title).toBe(title)
    expect(banner.detail).toBe(describeApiError(error).detail)
    expect(banner.detail).toContain("조회는 계속")
  })
})

describe("parseRetryAfter", () => {
  const now = Date.parse("2026-10-05T00:00:00Z")

  it("reads delta-seconds", () => {
    expect(parseRetryAfter("120", now)).toBe(120)
    expect(parseRetryAfter(" 3 ", now)).toBe(3)
  })

  it("reads an HTTP-date relative to now", () => {
    expect(parseRetryAfter("Mon, 05 Oct 2026 00:00:30 GMT", now)).toBe(30)
  })

  it("is null when absent or unreadable", () => {
    expect(parseRetryAfter(null, now)).toBeNull()
    expect(parseRetryAfter("soon", now)).toBeNull()
  })
})

describe("buildRequestInit", () => {
  it("sends the CSRF token on POST", () => {
    const init = buildRequestInit("POST", {
      body: { version: "v1" },
      csrf: "token-1",
    })
    const headers = init.headers as Record<string, string>
    expect(headers[CSRF_HEADER_NAME]).toBe("token-1")
    expect(headers["content-type"]).toBe(JSON_MEDIA_TYPE)
    expect(init.body).toBe(JSON.stringify({ version: "v1" }))
  })

  it("sends no CSRF token on GET", () => {
    const headers = buildRequestInit("GET", { csrf: "token-1" })
      .headers as Record<string, string>
    expect(headers[CSRF_HEADER_NAME]).toBeUndefined()
  })

  it("never asks the browser to cache", () => {
    expect(buildRequestInit("GET", { csrf: null }).cache).toBe("no-store")
  })
})

describe("secretApiPath", () => {
  it("encodes each segment", () => {
    expect(secretApiPath("dev", "svc a", "N#1", "/reveal")).toBe(
      `${SECRETS_PATH}/dev/svc%20a/N%231/reveal`
    )
  })
})

describe("auditSearchParams", () => {
  it("drops empty filters and keeps the page", () => {
    const params = auditSearchParams(
      { ...EMPTY_AUDIT_FILTERS, actor: " alice ", operation: "reveal" },
      { limit: 50, cursor: "abc" }
    )
    expect(Object.fromEntries(params)).toEqual({
      actor: "alice",
      operation: "reveal",
      limit: "50",
      cursor: "abc",
    })
  })

  it("passes resolved instants through unchanged", () => {
    const params = auditSearchParams(
      {
        ...EMPTY_AUDIT_FILTERS,
        since: "2026-10-05T00:00:00.000Z",
        until: "2026-10-05T09:30:00+09:00",
      },
      { limit: 10, cursor: null }
    )
    expect(params.get("since")).toBe("2026-10-05T00:00:00.000Z")
    expect(params.get("until")).toBe("2026-10-05T09:30:00+09:00")
  })

  it("refuses a time without an offset or one it cannot read, rather than dropping the filter", () => {
    const page = { limit: 10, cursor: null }
    for (const bad of ["2026-10-05T09:30", "not a time"]) {
      expect(() =>
        auditSearchParams({ ...EMPTY_AUDIT_FILTERS, since: bad }, page)
      ).toThrow(RangeError)
      expect(() =>
        auditSearchParams({ ...EMPTY_AUDIT_FILTERS, until: bad }, page)
      ).toThrow(RangeError)
    }
  })
})

/** The zone's offset at an instant as Intl names it: `GMT+08:27:52`, `GMT+09:00`. */
function longOffset(epochMs: number): string {
  return (
    new Intl.DateTimeFormat("en-US", {
      timeZone: DISPLAY_TIME_ZONE,
      timeZoneName: "longOffset",
    })
      .formatToParts(epochMs)
      .find((part) => part.type === "timeZoneName")?.value ?? ""
  )
}

function offsetMs(name: string): number {
  const match = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(name)
  if (match === null) throw new RangeError(`not an offset: ${name}`)
  const [, sign, hours, minutes, seconds = "0"] = match
  const ms =
    ((Number(hours) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000
  return sign === "-" ? -ms : ms
}

describe("localInputToIso", () => {
  it("reads a datetime-local value as a KST wall clock", () => {
    expect(localInputToIso("2026-10-05T09:30")).toBe("2026-10-05T00:30:00.000Z")
    expect(localInputToIso("2026-12-03T00:14:27")).toBe(
      "2026-12-02T15:14:27.000Z"
    )
  })

  // Seoul's offset as tzdata has it: local mean time (+08:27:52) that far back, and +08:30
  // until 1961-08-09T15:30Z — so 23:00 that day is still +08:30, an hour before the switch.
  it.each([
    {
      wallClock: "0050-06-01T12:00",
      iso: "0050-06-01T03:32:08.000Z",
      offset: "GMT+08:27:52",
    },
    {
      wallClock: "1961-08-09T23:00",
      iso: "1961-08-09T14:30:00.000Z",
      offset: "GMT+08:30",
    },
  ])(
    "reads $wallClock with the offset Seoul had then ($offset)",
    ({ wallClock, iso, offset }) => {
      // A year below 100 stays as written (not 1950), to the second.
      expect(localInputToIso(wallClock)).toBe(iso)
      expect(isoToLocalInput(iso)).toBe(`${wallClock}:00`)
      // An oracle apart from format.ts: the instant plus Intl's named offset there is the
      // wall clock.
      const at = Date.parse(iso)
      expect(longOffset(at)).toBe(offset)
      expect(new Date(at + offsetMs(longOffset(at))).toISOString()).toBe(
        `${wallClock}:00.000Z`
      )
    }
  )

  it("refuses a value that names no time", () => {
    for (const value of [
      "not a time",
      "2026-02-30T10:00",
      "2026-10-05T24:00",
      "2026-10-05T09:30Z",
      "2026-10-05",
    ]) {
      expect(() => localInputToIso(value), value).toThrow(RangeError)
    }
  })
})

describe("auditBucketsParams", () => {
  const window = {
    since: "2026-12-04T10:00:00.000Z",
    until: "2026-12-05T11:00:00.000Z",
  }

  it("sends the search's own conditions with the step, and no page", () => {
    const params = auditBucketsParams(
      { ...EMPTY_AUDIT_FILTERS, ...window, actor: " alice ", env: "" },
      3600
    )
    expect(Object.fromEntries(params)).toEqual({
      actor: "alice",
      ...window,
      bucket_seconds: "3600",
    })
  })

  it("refuses a window without both bounds", () => {
    for (const open of [
      { ...window, since: "" },
      { ...window, until: "" },
    ]) {
      expect(() =>
        auditBucketsParams({ ...EMPTY_AUDIT_FILTERS, ...open }, 3600)
      ).toThrow(RangeError)
    }
  })

  it("sends 자동 읽기 숨김 as hide_runner_reads=1 with the search and its buckets alike, and nothing when it is off", () => {
    const page = { limit: 50, cursor: null }
    const on = { ...EMPTY_AUDIT_FILTERS, ...window, hideRunnerReads: true }
    for (const params of [
      auditSearchParams(on, page),
      auditBucketsParams(on, 3600),
    ]) {
      expect(params.getAll("hide_runner_reads")).toEqual(["1"])
    }
    const off = { ...EMPTY_AUDIT_FILTERS, ...window }
    expect(off.hideRunnerReads).toBe(false)
    for (const params of [
      auditSearchParams(off, page),
      auditBucketsParams(off, 3600),
    ]) {
      expect(params.has("hide_runner_reads")).toBe(false)
    }
  })
})

describe("auditPathSeriesParams", () => {
  it("sends the window and its step, and nothing else", () => {
    const window = resolvePreset(
      LEDGER_SERIES_PRESET,
      Date.parse("2026-12-12T03:14:15.000Z")
    )
    const { stepSeconds } = presetOf(LEDGER_SERIES_PRESET)
    expect(
      Object.fromEntries(auditPathSeriesParams(window, stepSeconds))
    ).toEqual({
      since: window.since,
      until: window.until,
      bucket_seconds: String(stepSeconds),
    })
  })

  it("refuses a window without both bounds, or a bound without an offset", () => {
    const window = {
      since: "2026-12-04T12:00:00.000Z",
      until: "2026-12-11T18:00:00.000Z",
    }
    for (const bad of [
      { ...window, since: "" },
      { ...window, until: "" },
      { ...window, since: "2026-12-04T12:00:00" },
      { ...window, until: "not a time" },
    ]) {
      expect(
        () => auditPathSeriesParams(bad, 21600),
        JSON.stringify(bad)
      ).toThrow(RangeError)
    }
  })
})

describe("isoToLocalInput", () => {
  it("is the instant's KST wall clock", () => {
    expect(isoToLocalInput("2026-12-02T15:14:27.000Z")).toBe(
      "2026-12-03T00:14:27"
    )
  })

  it("is the datetime-local value localInputToIso reads back to the same instant", () => {
    for (const iso of [
      "2026-12-05T10:00:00.000Z",
      "2026-01-31T23:59:30.000Z",
      "2026-07-01T00:00:00.000Z",
    ]) {
      const local = isoToLocalInput(iso)
      expect(local).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/)
      expect(localInputToIso(local)).toBe(iso)
    }
  })

  it("refuses a time it cannot read", () => {
    expect(() => isoToLocalInput("not a time")).toThrow(RangeError)
  })
})
