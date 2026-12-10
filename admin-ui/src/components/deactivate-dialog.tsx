import * as React from "react"
import { useQueryClient } from "@tanstack/react-query"
import { TriangleAlertIcon } from "lucide-react"

import { ErrorAlert } from "@/components/error-alert"
import { Alert, AlertDescription } from "@/components/ui/alert"
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Field, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { toast } from "@/components/ui/toast"
import { PROD_ENV } from "@/lib/constants"
import { queryKeys } from "@/lib/query"
import type { SecretRef } from "@/lib/route"
import { useApi } from "@/session"

export type DeactivateTarget = {
  secret: SecretRef
  path: string
  current: string
}

/**
 * Switching a path off always goes through this confirmation (kv#90), with focus opening
 * on 취소. A `prod` path also has to be typed out before 경로 끄기 is enabled.
 */
export function DeactivateDialog({
  target,
  onClose,
}: {
  target: DeactivateTarget | null
  onClose: () => void
}) {
  const api = useApi()
  const queryClient = useQueryClient()
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<unknown>(null)
  const [typed, setTyped] = React.useState("")
  const cancelRef = React.useRef<HTMLButtonElement>(null)
  const typedId = React.useId()
  // The parent clears `target` on close while the popup is still animating out: it keeps
  // showing the last target it had (held in state, set while rendering when it changes),
  // so the path and version do not empty on the way out.
  const [held, setHeld] = React.useState<DeactivateTarget | null>(target)
  if (target !== null && target !== held) setHeld(target)
  const shown = target ?? held
  // The path must be typed exactly (surrounding whitespace aside, as a paste may add it).
  const typingRequired = shown?.secret.env === PROD_ENV
  const typedMismatch = typingRequired && typed.trim() !== shown?.path

  function handleOpenChange(open: boolean) {
    if (open || pending) return
    setError(null)
    setTyped("")
    onClose()
  }

  async function confirm() {
    if (target === null || typedMismatch) return
    setPending(true)
    setError(null)
    try {
      const result = await api.deactivate(
        target.secret.env,
        target.secret.service,
        target.secret.secretName
      )
      toast.add({
        title: `${result.path} 꺼짐`,
        description: "다시 켜려면 버전 표에서 버전을 활성화하세요.",
        type: "success",
      })
      setPending(false)
      setTyped("")
      onClose()
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.secret(target.path),
        }),
        queryClient.invalidateQueries({ queryKey: queryKeys.inventory }),
        queryClient.invalidateQueries({ queryKey: queryKeys.overview }),
      ])
    } catch (caught) {
      setError(caught)
      setPending(false)
    }
  }

  return (
    <AlertDialog open={target !== null} onOpenChange={handleOpenChange}>
      <AlertDialogContent initialFocus={cancelRef}>
        <AlertDialogHeader>
          <AlertDialogTitle>경로 끄기</AlertDialogTitle>
          <AlertDialogDescription render={<div />}>
            <span className="font-mono" data-testid="deactivate-path">
              {shown?.path}
            </span>{" "}
            의 활성 버전{" "}
            <span className="font-mono" data-testid="deactivate-current">
              {shown?.current}
            </span>{" "}
            을 끕니다. 버전과 값은 그대로 남고, 버전을 다시 활성화하면 켜집니다.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <Alert variant="destructive">
          <TriangleAlertIcon />
          <AlertDescription data-testid="deactivate-warning">
            이 경로를 읽는 잡은 다음 실행부터 실패합니다. 이미 돌고 있는
            프로세스는 값을 그대로 갖고 있습니다.
          </AlertDescription>
        </Alert>
        {typingRequired && (
          <Field>
            <FieldLabel htmlFor={typedId}>
              확인하려면 경로를 그대로 입력하세요
            </FieldLabel>
            <Input
              id={typedId}
              data-testid="deactivate-confirm-path"
              className="font-mono"
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              disabled={pending}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
            />
          </Field>
        )}
        {error !== null && <ErrorAlert error={error} />}
        <AlertDialogFooter>
          <AlertDialogCancel ref={cancelRef} disabled={pending}>
            취소
          </AlertDialogCancel>
          <Button onClick={confirm} disabled={pending || typedMismatch}>
            {pending && <Spinner data-icon="inline-start" />}
            경로 끄기
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
