import { Badge } from "@/components/ui/badge"

export function ActiveBadge({
  activeVersion,
}: {
  activeVersion: string | null
}) {
  return activeVersion === null ? (
    <Badge variant="destructive">활성 버전 없음</Badge>
  ) : (
    <Badge variant="secondary">
      활성 <span className="font-mono">{activeVersion}</span>
    </Badge>
  )
}

export function OwnSecretBadge() {
  return (
    <Badge variant="outline" title="관리 앱 자신의 시크릿 — 재시작 후 적용">
      자기 시크릿 · 재시작 후 적용
    </Badge>
  )
}
