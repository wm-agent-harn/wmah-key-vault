import * as React from "react"

import { ErrorAlert } from "@/components/error-alert"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"

type Content = typeof import("@/components/command-palette").PaletteContent

// The connection dropped, or a deploy since this page was opened replaced the hashed files.
// Only a reload helps either way: a browser remembers a failed import() for as long as the
// page lives and does not ask again (measured on Chromium 153).
const PALETTE_LOAD_FAILED =
  "경로 검색을 불러오지 못했습니다. 화면을 새로고침한 뒤 다시 여세요."

/**
 * The path search. The dialog opens at once, its content — the search and the libraries
 * under it, a tenth of the JS, which no screen shows — is fetched the first time it does.
 * Opened only with its content, it would leave the focus, and so every key typed for the
 * search, in the field behind it: on the write screen, the secret's value.
 */
export function PaletteDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [Content, setContent] = React.useState<Content | null>(null)
  const [error, setError] = React.useState<unknown>(null)
  // The content came after the dialog had moved the focus to itself, so its search box has
  // to take it. Content there from the start is focused by the dialog, which by then has
  // noted where the focus came from; taking it earlier would lose that on closing.
  const [cameLate, setCameLate] = React.useState(false)

  React.useEffect(() => {
    if (!open || Content !== null) return
    let waiting = true
    import("@/components/command-palette").then(
      ({ PaletteContent }) => {
        setContent(() => PaletteContent)
        setCameLate(waiting)
      },
      (cause) => setError(new Error(PALETTE_LOAD_FAILED, { cause }))
    )
    return () => {
      waiting = false
    }
  }, [open, Content])

  function change(next: boolean) {
    setCameLate(false)
    onOpenChange(next)
  }

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent
        className="top-1/3 translate-y-0 overflow-hidden rounded-xl! p-0"
        showCloseButton={false}
      >
        <DialogHeader className="sr-only">
          <DialogTitle>경로 검색</DialogTitle>
          <DialogDescription>시크릿 경로를 입력해 이동합니다</DialogDescription>
        </DialogHeader>
        {Content !== null ? (
          <Content
            autoFocus={cameLate}
            go={(run) => {
              change(false)
              run()
            }}
          />
        ) : error !== null ? (
          <div className="p-2">
            <ErrorAlert error={error} />
          </div>
        ) : (
          <div className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground">
            <Spinner /> 경로 검색 여는 중
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
