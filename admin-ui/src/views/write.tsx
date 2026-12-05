import * as React from "react"
import { useQueryClient } from "@tanstack/react-query"
import { SaveIcon, TriangleAlertIcon } from "lucide-react"

import { ErrorAlert } from "@/components/error-alert"
import { PageHeader } from "@/components/page-header"
import { Status } from "@/components/status"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import type { WriteResult } from "@/lib/api-types"
import { OWN_SERVICE_SEGMENT } from "@/lib/constants"
import { isOwnSecretService } from "@/lib/format"
import { queryKeys } from "@/lib/query"
import { routeHref, secretRefFromPath, type SecretRef } from "@/lib/route"
import { useApi } from "@/session"

/**
 * A new secret, or a new version of an existing one. The value is held only while it is
 * typed: it is sent in one plain request (not a cached mutation, whose state would keep
 * it) and cleared from state as soon as the request settles.
 */
export function WriteView({ secret }: { secret: SecretRef | null }) {
  const api = useApi()
  const queryClient = useQueryClient()
  const [env, setEnv] = React.useState(secret?.env ?? "")
  const [service, setService] = React.useState(secret?.service ?? "")
  const [secretName, setSecretName] = React.useState(secret?.secretName ?? "")
  const [value, setValue] = React.useState("")
  const [activate, setActivate] = React.useState(false)
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<unknown>(null)
  const [written, setWritten] = React.useState<WriteResult | null>(null)

  const fixedPath = secret !== null
  const ownSecret = isOwnSecretService(service)
  const path = [env, service, secretName]
    .map((segment) => segment.trim())
    .join("/")
  const complete =
    [env, service, secretName].every((segment) => segment.trim() !== "") &&
    value !== ""

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!complete) return
    setPending(true)
    setError(null)
    setWritten(null)
    try {
      const result = await api.writeSecret(path, value, activate)
      setWritten(result)
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.secret(result.path),
        }),
        queryClient.invalidateQueries({ queryKey: queryKeys.inventory }),
        queryClient.invalidateQueries({ queryKey: queryKeys.overview }),
      ])
    } catch (caught) {
      setError(caught)
    } finally {
      // Cleared whether or not the write landed: a retry means typing it again.
      setValue("")
      setPending(false)
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={fixedPath ? "새 버전 쓰기" : "새 시크릿 쓰기"}
        description="값은 이 화면을 떠나거나 저장하면 지워집니다. 삭제 기능은 없습니다."
      />
      {written && (
        <Alert data-testid="write-result">
          {/* The new version's state in the versions table's own marks: active, or written
              and waiting (대기). */}
          <AlertTitle className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>
              버전 <span className="font-mono">{written.version}</span> 저장됨
            </span>
            <Status kind={written.is_active ? "active" : "pending"}>
              {written.is_active ? "활성화됨" : "활성화 안 함"}
            </Status>
          </AlertTitle>
          <AlertDescription>
            <a
              className="underline underline-offset-4"
              href={routeHref({
                name: "secret",
                secret: secretRefFromPath(written.path),
              })}
            >
              <span className="font-mono">{written.path}</span> 상세 보기
            </a>
          </AlertDescription>
        </Alert>
      )}
      {written?.restart_required && (
        <Alert variant="destructive" data-testid="restart-required">
          <TriangleAlertIcon />
          <AlertTitle>재시작 후 적용</AlertTitle>
          <AlertDescription>
            관리 앱 자신의 시크릿을 바꿨습니다. 관리 앱을 재시작해야 반영됩니다.
          </AlertDescription>
        </Alert>
      )}
      {error !== null && <ErrorAlert error={error} />}
      <Card>
        <CardContent>
          <form
            onSubmit={submit}
            autoComplete="off"
            className="flex flex-col gap-4"
          >
            <FieldGroup>
              <div className="grid gap-4 md:grid-cols-3">
                <Field>
                  <FieldLabel htmlFor="write-env">env</FieldLabel>
                  <Input
                    id="write-env"
                    value={env}
                    onChange={(event) => setEnv(event.target.value)}
                    readOnly={fixedPath}
                    required
                    autoComplete="off"
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="write-service">service</FieldLabel>
                  <Input
                    id="write-service"
                    value={service}
                    onChange={(event) => setService(event.target.value)}
                    readOnly={fixedPath}
                    required
                    autoComplete="off"
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="write-name">secret name</FieldLabel>
                  <Input
                    id="write-name"
                    value={secretName}
                    onChange={(event) => setSecretName(event.target.value)}
                    readOnly={fixedPath}
                    required
                    autoComplete="off"
                  />
                </Field>
              </div>
              {ownSecret && (
                <Alert variant="destructive" data-testid="own-secret-warning">
                  <TriangleAlertIcon />
                  <AlertTitle>
                    관리 앱 자신의 시크릿 ({OWN_SERVICE_SEGMENT})
                  </AlertTitle>
                  <AlertDescription>
                    저장해도 관리 앱이 재시작할 때 적용됩니다. 로그인·연결
                    설정이 바뀔 수 있습니다.
                  </AlertDescription>
                </Alert>
              )}
              <Field>
                <FieldLabel htmlFor="write-value">값</FieldLabel>
                <Input
                  id="write-value"
                  type="password"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  value={value}
                  onChange={(event) => setValue(event.target.value)}
                  required
                />
                <FieldDescription>
                  입력은 가려지고 브라우저 자동완성은 꺼져 있습니다.
                </FieldDescription>
              </Field>
              <Field orientation="horizontal">
                <Switch
                  id="write-activate"
                  checked={activate}
                  onCheckedChange={setActivate}
                />
                <FieldContent>
                  <FieldLabel htmlFor="write-activate">바로 활성화</FieldLabel>
                  <FieldDescription>
                    끄면 버전만 저장되고 활성 버전은 그대로입니다.
                  </FieldDescription>
                </FieldContent>
              </Field>
            </FieldGroup>
            <div className="flex justify-end">
              <Button type="submit" disabled={!complete || pending}>
                {pending ? (
                  <Spinner data-icon="inline-start" />
                ) : (
                  <SaveIcon data-icon="inline-start" />
                )}
                저장
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}
