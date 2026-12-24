import { Status } from "@/components/status"

/**
 * Whether a path has an active version, and which one. The inventory's rows draw it with
 * `showVersion={false}`: the version's ID, 25 characters, widened their 상태 column by
 * about 75 px, so the table did not fit a 1440 px window (#126). The secret's own page,
 * one click away, shows it.
 */
export function ActiveBadge({
  activeVersion,
  showVersion = true,
}: {
  activeVersion: string | null
  showVersion?: boolean
}) {
  return activeVersion === null ? (
    <Status kind="off">활성 버전 없음</Status>
  ) : (
    <Status kind="active">
      활성
      {showVersion && (
        <>
          {" "}
          <span className="font-mono">{activeVersion}</span>
        </>
      )}
    </Status>
  )
}

export function OwnSecretBadge() {
  return (
    <Status kind="warning" title="관리 앱 자신의 시크릿 — 재시작 후 적용">
      자기 시크릿 · 재시작 후 적용
    </Status>
  )
}
