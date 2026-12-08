import * as React from "react"
import { useQueryClient } from "@tanstack/react-query"
import { ArrowRightIcon, TriangleAlertIcon } from "lucide-react"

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
import { Spinner } from "@/components/ui/spinner"
import { toast } from "@/components/ui/toast"
import { queryKeys } from "@/lib/query"
import type { SecretRef } from "@/lib/route"
import { useApi } from "@/session"

export type ActivateTarget = {
  secret: SecretRef
  path: string
  current: string | null
  target: string
  rollback: boolean
  ownSecret: boolean
}

/**
 * Switching the active version always goes through this confirmation: current → target.
 * The confirm button says what it does to which version, and focus opens on 취소.
 */
export function ActivateDialog({
  target,
  onClose,
}: {
  target: ActivateTarget | null
  onClose: () => void
}) {
  const api = useApi()
  const queryClient = useQueryClient()
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<unknown>(null)
  const cancelRef = React.useRef<HTMLButtonElement>(null)
  // The parent clears `target` on close while the popup is still animating out: it keeps
  // showing the last target it had (held in state, set while rendering when it changes),
  // so the text does not empty and the title does not flip 롤백 → 활성화 on the way out.
  const [held, setHeld] = React.useState<ActivateTarget | null>(target)
  if (target !== null && target !== held) setHeld(target)
  const shown = target ?? held

  function handleOpenChange(open: boolean) {
    if (open || pending) return
    setError(null)
    onClose()
  }

  async function confirm() {
    if (target === null) return
    setPending(true)
    setError(null)
    try {
      const result = await api.activate(
        target.secret.env,
        target.secret.service,
        target.secret.secretName,
        target.target
      )
      toast.add({
        title: `${result.version} 활성화됨`,
        description: result.restart_required
          ? "관리 앱 자신의 시크릿 — 재시작 후 적용됩니다."
          : undefined,
        type: "success",
      })
      setPending(false)
      onClose()
      // The activation changed what these screens show; they re-read on the operator's
      // own action, which this was.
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

  const verb = shown?.rollback ? "롤백" : "활성화"
  return (
    <AlertDialog open={target !== null} onOpenChange={handleOpenChange}>
      {/* Wide enough for two version names side by side (rv_<UTC time> is 25 characters);
          the transition wraps rather than overflowing when they are not. */}
      <AlertDialogContent
        initialFocus={cancelRef}
        className="data-[size=default]:sm:max-w-xl"
      >
        <AlertDialogHeader>
          <AlertDialogTitle>버전 {verb}</AlertDialogTitle>
          <AlertDialogDescription render={<div />}>
            <span className="font-mono" data-testid="activate-path">
              {shown?.path}
            </span>{" "}
            의 활성 버전을 바꿉니다.
            <span
              className="mt-2 flex flex-wrap items-center justify-center gap-2 font-mono text-base text-foreground"
              data-testid="activate-transition"
            >
              <span data-testid="activate-current">
                {shown?.current ?? "(없음)"}
              </span>
              <ArrowRightIcon aria-hidden="true" />
              <span className="sr-only">에서</span>
              <span data-testid="activate-target">{shown?.target}</span>
            </span>
            {/* When it applies (common rule 4). A consumer is handed the active version only
                when wmah-secret-run starts it, and a binding pinned with `version:` or
                `selector:` never follows a switch (runbook §3 step 3); the app's own
                secrets say so in the warning below. */}
            {shown !== null && !shown.ownSecret && (
              <span className="mt-2 block" data-testid="activate-applies">
                이 경로를 읽는 소비자는 다음에 기동할 때부터{" "}
                <span className="font-mono">{shown.target}</span> 버전을
                받습니다. 이미 실행 중인 프로세스와 manifest 에서{" "}
                <span className="font-mono">version:</span> 또는{" "}
                <span className="font-mono">selector:</span> 로 고정한 바인딩은
                바뀌지 않습니다.
              </span>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {shown?.ownSecret && (
          <Alert variant="destructive">
            <TriangleAlertIcon />
            <AlertDescription>
              관리 앱 자신의 시크릿입니다. 앱을 재시작해야 적용됩니다.
            </AlertDescription>
          </Alert>
        )}
        {error !== null && <ErrorAlert error={error} />}
        <AlertDialogFooter>
          <AlertDialogCancel ref={cancelRef} disabled={pending}>
            취소
          </AlertDialogCancel>
          <Button onClick={confirm} disabled={pending}>
            {pending && <Spinner data-icon="inline-start" />}
            <span>
              <span className="font-mono">{shown?.target}</span>
              {shown?.rollback ? "로 롤백" : " 활성화"}
            </span>
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
