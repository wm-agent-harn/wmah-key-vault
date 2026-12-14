import * as React from "react"
import { CopyIcon, EyeIcon, EyeOffIcon, XIcon } from "lucide-react"

import { ErrorAlert } from "@/components/error-alert"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { toast } from "@/components/ui/toast"
import {
  REVEAL_AUTO_HIDE_SECONDS,
  REVEAL_COUNTDOWN_TICK_MS,
  REVEAL_REASON_MAX_LENGTH,
  SENSITIVE_ATTR,
} from "@/lib/constants"
import type { SecretRef } from "@/lib/route"
import { useApi } from "@/session"

// The revealed value is the app's one sensitive node: hidden while a navigation is pending.
const SENSITIVE = { [SENSITIVE_ATTR]: "" }

/**
 * One version's plaintext, opened inside its row of the versions table: reason first, then
 * the value — for REVEAL_AUTO_HIDE_SECONDS, after which it is gone.
 *
 * - The value lives in this component's state and nowhere else: not in the URL, not in
 *   storage, not in the query cache (the request is a plain call, not a cached mutation
 *   or query), and it is never logged. Hiding sets it to null, which removes the node from
 *   the DOM.
 * - One reveal is one request, so one `read_access` event — nothing here re-reads, and
 *   every reveal takes its own reason.
 * - The panel belongs to one version: the table mounts it for the one expanded row (keyed
 *   by the version) and unmounts it on collapse, so another version is another instance
 *   that starts empty.
 * - An answer — value or failure — that comes back after the panel collapsed is dropped.
 *   The unmount is what drops it on a collapse: the answer lands on a panel that is gone,
 *   and that is what reveal.spec.ts's slow-answer tests pin. `generation` drops it too:
 *   should the panel ever stay mounted across a collapse, and on every `hashchange` (below).
 * - Nothing clears the clipboard after 복사: a browser tab cannot do it reliably (#105).
 *
 * Across paths the guarantee rests on the route: every route change remounts the screen
 * (App.tsx keys it by the route), so a panel never outlives its path, even when another
 * path has a version of the same name. The remount lands a frame after the hash changes
 * (App.tsx defers the route for its cross-fade), so a shown value is also dropped on every
 * `hashchange` — including a navigation superseded before it landed (A → B → A), which
 * replaces no screen at all — and hidden by CSS until then (SENSITIVE_ATTR). A reveal
 * still waiting for its answer is dropped on every `hashchange` as well: its answer is not
 * shown, and the form takes the request again.
 */
export function RevealPanel({
  id,
  secret,
  version,
  onCollapse,
}: {
  id: string
  secret: SecretRef
  version: string
  onCollapse: () => void
}) {
  const api = useApi()
  const [reason, setReason] = React.useState("")
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<unknown>(null)
  const [value, setValue] = React.useState<string | null>(null)
  const [hidden, setHidden] = React.useState(false)
  const [remaining, setRemaining] = React.useState(REVEAL_AUTO_HIDE_SECONDS)
  // Bumped on collapse, on every hashchange and on unmount. A reveal answer that comes
  // back for an older generation is dropped: the server has recorded the authorization,
  // but the operator stopped waiting for this version, so its value is not shown at all.
  const generation = React.useRef(0)
  const region = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    // Any navigation drops a reveal still waiting for its answer, even one superseded
    // before it landed (A → B → A), which keeps this panel mounted.
    const drop = () => {
      generation.current += 1
      setPending(false)
    }
    window.addEventListener("hashchange", drop)
    return () => {
      window.removeEventListener("hashchange", drop)
      generation.current += 1
    }
  }, [])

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
    // Any navigation drops it at once, before the screen it is on is replaced.
    window.addEventListener("hashchange", hide)
    return () => {
      window.clearTimeout(hideTimer)
      window.clearInterval(tick)
      window.removeEventListener("hashchange", hide)
    }
  }, [value, hide])

  // The control that had focus (평문 보기, 지금 숨기기, 복사) leaves with the view it was
  // in. Focus that was dropped that way goes back to the panel, so Escape still collapses
  // it; focus the operator moved elsewhere stays where it is.
  const view = value !== null ? "shown" : hidden ? "hidden" : "form"
  React.useEffect(() => {
    if (view !== "form" && document.activeElement === document.body)
      region.current?.focus()
  }, [view])

  function collapse() {
    generation.current += 1
    onCollapse()
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (reason.trim() === "") return
    const mine = generation.current
    setPending(true)
    setError(null)
    try {
      const result = await api.reveal(
        secret.env,
        secret.service,
        secret.secretName,
        version,
        reason
      )
      // Collapsed while waiting: the server has recorded the authorization, but the panel
      // that asked is gone, so the value is not shown at all.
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

  const closeButton = (
    <Button type="button" variant="outline" size="sm" onClick={collapse}>
      <XIcon data-icon="inline-start" />
      닫기
    </Button>
  )
  const reasonMissing = reason.trim() === ""
  return (
    <div
      ref={region}
      id={id}
      role="region"
      aria-labelledby={`${id}-title`}
      tabIndex={-1}
      className="flex max-w-2xl flex-col gap-3 py-2 whitespace-normal outline-none"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return
        event.stopPropagation()
        collapse()
      }}
    >
      <h2 id={`${id}-title`} className="text-sm font-medium">
        평문 보기 · <span className="font-mono">{version}</span>
      </h2>
      {error !== null && <ErrorAlert error={error} />}
      {value !== null ? (
        <div className="flex flex-col gap-3" data-testid="reveal-shown">
          <code
            {...SENSITIVE}
            data-testid="revealed-value"
            className="block max-h-48 overflow-auto rounded-lg border bg-muted p-3 font-mono text-sm break-all whitespace-pre-wrap"
          >
            {value}
          </code>
          <p className="text-sm text-muted-foreground" aria-live="polite">
            <span data-testid="reveal-countdown">{remaining}</span>초 후
            자동으로 숨깁니다.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="sm" onClick={copy}>
              <CopyIcon data-icon="inline-start" />
              복사
            </Button>
            <Button type="button" size="sm" onClick={hide}>
              <EyeOffIcon data-icon="inline-start" />
              지금 숨기기
            </Button>
            {closeButton}
          </div>
        </div>
      ) : hidden ? (
        <div className="flex flex-col gap-3" data-testid="reveal-hidden">
          <Alert>
            <AlertDescription>
              값을 숨겼습니다. 다시 보려면 사유를 새로 입력해야 하며, 그것도
              감사에 기록됩니다.
            </AlertDescription>
          </Alert>
          <div className="flex flex-wrap gap-2">{closeButton}</div>
        </div>
      ) : (
        <form onSubmit={submit} className="flex flex-col gap-3">
          <Field>
            <FieldLabel htmlFor={`${id}-reason`}>사유</FieldLabel>
            <Textarea
              id={`${id}-reason`}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              maxLength={REVEAL_REASON_MAX_LENGTH}
              required
              autoFocus
              autoComplete="off"
              placeholder="예: INC-123 회전된 토큰 확인"
            />
            <FieldDescription>
              사유는 감사 스트림에 그대로 남고 영구 보존됩니다 ({reason.length}/
              {REVEAL_REASON_MAX_LENGTH}).
            </FieldDescription>
          </Field>
          <div className="flex flex-wrap gap-2">
            {/* Stays focusable while disabled (aria-disabled, styled like `disabled`): a
                native disabled button drops focus to the page, and Escape would then no
                longer reach the panel while a reveal is pending. */}
            <Button
              type="submit"
              size="sm"
              disabled={reasonMissing || pending}
              focusableWhenDisabled
              className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
            >
              {pending ? (
                <Spinner data-icon="inline-start" />
              ) : (
                <EyeIcon data-icon="inline-start" />
              )}
              평문 보기
            </Button>
            {closeButton}
          </div>
        </form>
      )}
    </div>
  )
}
