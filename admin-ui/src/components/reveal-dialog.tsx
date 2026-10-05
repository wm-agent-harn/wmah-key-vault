import * as React from "react"
import { CopyIcon, EyeIcon, EyeOffIcon } from "lucide-react"

import { ErrorAlert } from "@/components/error-alert"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { toast } from "@/components/ui/toast"
import {
  REVEAL_AUTO_HIDE_SECONDS,
  REVEAL_COUNTDOWN_TICK_MS,
  REVEAL_REASON_MAX_LENGTH,
} from "@/lib/constants"
import type { SecretRef } from "@/lib/route"
import { useApi } from "@/session"

export type RevealTarget = { secret: SecretRef; path: string; version: string }

/**
 * Reason first, then the value — for REVEAL_AUTO_HIDE_SECONDS, after which it is gone.
 *
 * The value lives in this component's state and nowhere else: not in the URL, not in
 * storage, not in the query cache (the request is a plain call, not a cached mutation),
 * and it is never logged. Hiding sets it to null, which removes the node from the DOM.
 * One reveal is one request, so one `read_access` event — nothing here re-reads.
 */
export function RevealDialog({
  target,
  onClose,
}: {
  target: RevealTarget | null
  onClose: () => void
}) {
  const api = useApi()
  const [reason, setReason] = React.useState("")
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<unknown>(null)
  const [value, setValue] = React.useState<string | null>(null)
  const [hidden, setHidden] = React.useState(false)
  const [remaining, setRemaining] = React.useState(REVEAL_AUTO_HIDE_SECONDS)
  // Bumped by reset(), i.e. whenever the dialog closes — the only way its target changes,
  // since the dialog is modal. A reveal answer that comes back for an older generation is
  // dropped, so a slow response for one version can never surface under another version's
  // title. The dialog is mounted once and outlives each target, so its state alone cannot
  // tell "my answer" from "an answer I stopped waiting for".
  const generation = React.useRef(0)

  const hide = React.useCallback(() => {
    setValue(null)
    setHidden(true)
  }, [])

  React.useEffect(() => {
    if (value === null) return
    const shownAt = Date.now()
    const hideTimer = window.setTimeout(hide, REVEAL_AUTO_HIDE_SECONDS * 1000)
    const tick = window.setInterval(() => {
      const elapsed = Math.floor((Date.now() - shownAt) / 1000)
      setRemaining(Math.max(0, REVEAL_AUTO_HIDE_SECONDS - elapsed))
    }, REVEAL_COUNTDOWN_TICK_MS)
    return () => {
      window.clearTimeout(hideTimer)
      window.clearInterval(tick)
    }
  }, [value, hide])

  function reset() {
    generation.current += 1
    setReason("")
    setPending(false)
    setError(null)
    setValue(null)
    setHidden(false)
  }

  function handleOpenChange(open: boolean) {
    if (open) return
    reset()
    onClose()
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (target === null || reason.trim() === "") return
    const mine = generation.current
    setPending(true)
    setError(null)
    try {
      const result = await api.reveal(
        target.secret.env,
        target.secret.service,
        target.secret.secretName,
        target.version,
        reason
      )
      // Closed or retargeted while waiting: the server has recorded the authorization,
      // but this dialog no longer shows that secret, so the value is not shown at all.
      if (generation.current !== mine) return
      setReason("")
      setHidden(false)
      setRemaining(REVEAL_AUTO_HIDE_SECONDS)
      setValue(result.value)
    } catch (caught) {
      if (generation.current !== mine) return
      setError(caught)
    } finally {
      if (generation.current === mine) setPending(false)
    }
  }

  async function copy() {
    if (value === null) return
    try {
      await navigator.clipboard.writeText(value)
      toast.add({ title: "클립보드에 복사했습니다", type: "success" })
    } catch (caught) {
      setError(caught)
    }
  }

  const reasonMissing = reason.trim() === ""
  return (
    <Dialog open={target !== null} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>평문 보기</DialogTitle>
          <DialogDescription>
            <span className="font-mono">{target?.path}</span> · 버전{" "}
            <span className="font-mono">{target?.version}</span>
          </DialogDescription>
        </DialogHeader>
        {error !== null && <ErrorAlert error={error} />}
        {value !== null ? (
          <div className="flex flex-col gap-3" data-testid="reveal-shown">
            <code
              data-testid="revealed-value"
              className="block max-h-48 overflow-auto rounded-lg border bg-muted p-3 font-mono text-sm break-all whitespace-pre-wrap"
            >
              {value}
            </code>
            <p className="text-sm text-muted-foreground" aria-live="polite">
              <span data-testid="reveal-countdown">{remaining}</span>초 후
              자동으로 숨깁니다.
            </p>
            <DialogFooter>
              <Button variant="outline" onClick={copy}>
                <CopyIcon data-icon="inline-start" />
                복사
              </Button>
              <Button onClick={hide}>
                <EyeOffIcon data-icon="inline-start" />
                지금 숨기기
              </Button>
            </DialogFooter>
          </div>
        ) : hidden ? (
          <div className="flex flex-col gap-3" data-testid="reveal-hidden">
            <Alert>
              <AlertDescription>
                값을 숨겼습니다. 다시 보려면 사유를 새로 입력해야 하며, 그것도
                감사에 기록됩니다.
              </AlertDescription>
            </Alert>
            <DialogFooter showCloseButton />
          </div>
        ) : (
          <form onSubmit={submit} className="flex flex-col gap-4">
            <Field>
              <FieldLabel htmlFor="reveal-reason">사유</FieldLabel>
              <Textarea
                id="reveal-reason"
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                maxLength={REVEAL_REASON_MAX_LENGTH}
                required
                autoComplete="off"
                placeholder="예: INC-123 회전된 토큰 확인"
              />
              <FieldDescription>
                사유는 감사 스트림에 그대로 남고 영구 보존됩니다 (
                {reason.length}/{REVEAL_REASON_MAX_LENGTH}).
              </FieldDescription>
            </Field>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => handleOpenChange(false)}
              >
                취소
              </Button>
              <Button type="submit" disabled={reasonMissing || pending}>
                {pending ? (
                  <Spinner data-icon="inline-start" />
                ) : (
                  <EyeIcon data-icon="inline-start" />
                )}
                평문 보기
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}
