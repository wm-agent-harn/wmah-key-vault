import * as React from "react"
import { SearchIcon } from "lucide-react"

import { ErrorAlert } from "@/components/error-alert"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { InputGroup, InputGroupAddon } from "@/components/ui/input-group"
import { Spinner } from "@/components/ui/spinner"
import { PALETTE_PLACEHOLDER, PALETTE_SEARCH_LABEL } from "@/lib/constants"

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
 * search, in the field behind it: on the write screen, the secret's value. Until then a
 * plain box takes what is typed and hands it over, the caret at its end: a search missing
 * its first letters would offer, and on Enter open, another secret.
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
  const [typed, setTyped] = React.useState("")

  React.useEffect(() => {
    if (!open || Content !== null) return
    let waiting = true
    import("@/components/command-palette").then(
      ({ PaletteContent }) => {
        // Closed meanwhile: the next open asks again and gets it from the browser.
        if (!waiting) return
        setContent(() => PaletteContent)
        setCameLate(true)
      },
      (cause) => {
        if (waiting) setError(new Error(PALETTE_LOAD_FAILED, { cause }))
      }
    )
    return () => {
      waiting = false
    }
  }, [open, Content])

  function change(next: boolean) {
    setCameLate(false)
    setTyped("")
    onOpenChange(next)
  }

  return (
    <Dialog open={open} onOpenChange={change}>
      {/* 40rem on a desktop holds production's longest paths whole, an own secret's beside
          its 자기 시크릿 badge; a window narrower than 672 px keeps 16 px a side, as the
          shared max-w-[calc(100%-2rem)] does (#135). cn() drops the shared sm:max-w-sm:
          the built CSS puts this rule before it, so without the merge 384 px would win. */}
      <DialogContent
        className="top-1/3 translate-y-0 overflow-hidden rounded-xl! p-0 sm:max-w-[min(40rem,calc(100%-2rem))]"
        showCloseButton={false}
      >
        <DialogHeader className="sr-only">
          <DialogTitle>경로 검색</DialogTitle>
          <DialogDescription>시크릿 경로를 입력해 이동합니다</DialogDescription>
        </DialogHeader>
        {Content !== null ? (
          <Content
            autoFocus={cameLate}
            initialSearch={typed}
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
          // The search box as CommandInput draws it, so that nothing moves when it comes.
          <div className="p-1">
            <div className="p-1 pb-0">
              <InputGroup className="h-8! rounded-lg! shadow-none! *:data-[slot=input-group-addon]:pl-2!">
                <input
                  value={typed}
                  onChange={(event) => {
                    // Closing, the box keeps the focus until it has faded out. What is
                    // typed by then was meant for the field behind it, the secret's value
                    // perhaps: kept, the next open would show it in plain text.
                    if (open) setTyped(event.target.value)
                  }}
                  placeholder={PALETTE_PLACEHOLDER}
                  aria-label={PALETTE_SEARCH_LABEL}
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck={false}
                  className="w-full text-sm outline-hidden placeholder:text-muted-foreground"
                />
                <InputGroupAddon>
                  <SearchIcon className="size-4 shrink-0 opacity-50" />
                </InputGroupAddon>
              </InputGroup>
            </div>
            <div className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground">
              <Spinner /> 경로 검색 여는 중
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
