import { Status } from "@/components/status"

export function ActiveBadge({
  activeVersion,
}: {
  activeVersion: string | null
}) {
  return activeVersion === null ? (
    <Status kind="off">활성 버전 없음</Status>
  ) : (
    <Status kind="active">
      활성 <span className="font-mono">{activeVersion}</span>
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
