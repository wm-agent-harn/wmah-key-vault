import { OWN_SERVICE_SEGMENT } from "@/lib/constants"

/** `<env>/wmah-vault-admin/<NAME>` — the app's own secrets, applied at its next restart. */
export function isOwnSecretPath(path: string | null): boolean {
  return path !== null && path.split("/")[1] === OWN_SERVICE_SEGMENT
}

export function isOwnSecretService(service: string): boolean {
  return service.trim() === OWN_SERVICE_SEGMENT
}

const TIMESTAMP_FORMAT = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
})

export function formatTimestamp(iso: string | null): string {
  if (iso === null) return "—"
  const instant = new Date(iso)
  return Number.isNaN(instant.getTime())
    ? iso
    : TIMESTAMP_FORMAT.format(instant)
}

/** Whether activating `target` goes back to a version created before the active one. */
export function isRollback(
  versions: { version: string; created_at: string }[],
  activeVersion: string | null,
  target: string
): boolean {
  if (activeVersion === null) return false
  const active = versions.find((item) => item.version === activeVersion)
  const candidate = versions.find((item) => item.version === target)
  if (!active || !candidate) return false
  return candidate.created_at < active.created_at
}
