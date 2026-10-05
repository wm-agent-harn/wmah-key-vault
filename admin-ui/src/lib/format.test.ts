import { describe, expect, it } from "vitest"

import { keylessKind } from "@/components/audit-table"
import { isPaletteShortcut } from "@/components/command-palette"
import { isOwnSecretPath, isOwnSecretService, isRollback } from "@/lib/format"
import { createQueryClient } from "@/lib/query"

describe("own secrets", () => {
  it("are the paths under the admin app's service segment", () => {
    expect(
      isOwnSecretPath("prod/wmah-vault-admin/WMAH_VAULT_ADMIN_OPERATORS")
    ).toBe(true)
    expect(isOwnSecretPath("prod/wmah-data/DATABASE_URL")).toBe(false)
    expect(isOwnSecretPath("wmah-vault-admin/x/y")).toBe(false)
    expect(isOwnSecretPath(null)).toBe(false)
    expect(isOwnSecretService(" wmah-vault-admin ")).toBe(true)
  })
})

describe("isRollback", () => {
  const versions = [
    { version: "v1", created_at: "2026-10-01T00:00:00+00:00" },
    { version: "v2", created_at: "2026-10-02T00:00:00+00:00" },
    { version: "v3", created_at: "2026-10-03T00:00:00+00:00" },
  ]

  it("is a version older than the active one", () => {
    expect(isRollback(versions, "v2", "v1")).toBe(true)
    expect(isRollback(versions, "v2", "v3")).toBe(false)
    expect(isRollback(versions, null, "v1")).toBe(false)
  })
})

describe("keylessKind", () => {
  it("separates this app's keyless reads from everyone else's", () => {
    expect(keylessKind({ can_decrypt: false, provenance: null })).toBe(
      "keyless"
    )
    expect(
      keylessKind({ can_decrypt: false, provenance: "batch_bootstrap" })
    ).toBe("keyless")
    expect(keylessKind({ can_decrypt: false, provenance: "admin_ui" })).toBe(
      "keyless-admin"
    )
    expect(keylessKind({ can_decrypt: true, provenance: null })).toBeNull()
    expect(keylessKind({ can_decrypt: null, provenance: null })).toBeNull()
  })
})

describe("isPaletteShortcut", () => {
  const key = {
    key: "k",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
  }

  it("is ⌘K or Ctrl+K and nothing else", () => {
    expect(isPaletteShortcut({ ...key, metaKey: true })).toBe(true)
    expect(isPaletteShortcut({ ...key, ctrlKey: true })).toBe(true)
    expect(isPaletteShortcut({ ...key, key: "K", ctrlKey: true })).toBe(true)
    expect(isPaletteShortcut(key)).toBe(false)
    expect(isPaletteShortcut({ ...key, ctrlKey: true, shiftKey: true })).toBe(
      false
    )
    expect(isPaletteShortcut({ ...key, key: "j", metaKey: true })).toBe(false)
  })
})

describe("createQueryClient", () => {
  it("never re-reads on its own", () => {
    const queries = createQueryClient().getDefaultOptions().queries
    expect(queries?.refetchOnWindowFocus).toBe(false)
    expect(queries?.refetchOnReconnect).toBe(false)
    expect(queries?.refetchInterval).toBe(false)
    expect(queries?.retry).toBe(false)
  })
})
