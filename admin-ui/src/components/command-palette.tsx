import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { FilePlusIcon, KeyRoundIcon } from "lucide-react"

import { ErrorAlert } from "@/components/error-alert"
import { Badge } from "@/components/ui/badge"
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import { Spinner } from "@/components/ui/spinner"
import { queryKeys } from "@/lib/query"
import { navigate, secretRefFromPath } from "@/lib/route"
import { useApi } from "@/session"

/** True for ⌘K on macOS and Ctrl+K elsewhere. */
export function isPaletteShortcut(
  event: Pick<
    KeyboardEvent,
    "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"
  >
): boolean {
  return (
    event.key.toLowerCase() === "k" &&
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey
  )
}

export function usePaletteShortcut(onOpen: () => void): void {
  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isPaletteShortcut(event)) return
      event.preventDefault()
      onOpen()
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [onOpen])
}

export function CommandPalette({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  function go(run: () => void) {
    onOpenChange(false)
    run()
  }

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="경로 검색"
      description="시크릿 경로를 입력해 이동합니다"
    >
      <PaletteContent go={go} />
    </CommandDialog>
  )
}

/** Mounted only while the palette is open: the dialog unmounts its content when closed. */
function PaletteContent({ go }: { go: (run: () => void) => void }) {
  const api = useApi()
  // Shares the inventory screen's cache and its session-long options (lib/query.ts):
  // opening the palette reads the inventory only when nothing is cached yet or a change made
  // here invalidated it — never on every open. Observing only while open keeps the closed
  // palette from holding the list in the cache; the list's own gcTime does that (kv#73).
  const inventory = useQuery({
    queryKey: queryKeys.inventory,
    queryFn: () => api.inventory(),
    staleTime: Infinity,
    gcTime: Infinity,
  })

  return (
    <Command>
      <CommandInput
        placeholder="env/service/NAME 검색…"
        aria-label="시크릿 경로 검색"
      />
      <CommandList>
        {inventory.isPending && (
          <div className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground">
            <Spinner /> 인벤토리 읽는 중
          </div>
        )}
        {inventory.isError && (
          <div className="p-2">
            <ErrorAlert error={inventory.error} />
          </div>
        )}
        {inventory.isSuccess && (
          <CommandEmpty>일치하는 경로가 없습니다.</CommandEmpty>
        )}
        {inventory.isSuccess && (
          <CommandGroup heading="시크릿">
            {inventory.data.secrets.map((secret) => (
              <CommandItem
                key={secret.path}
                value={secret.path}
                onSelect={() =>
                  go(() =>
                    navigate({
                      name: "secret",
                      secret: secretRefFromPath(secret.path),
                    })
                  )
                }
              >
                <KeyRoundIcon aria-hidden="true" />
                <span className="truncate font-mono">{secret.path}</span>
                {secret.own_secret && (
                  <Badge variant="outline">자기 시크릿</Badge>
                )}
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        <CommandGroup heading="동작">
          <CommandItem
            value="새 시크릿 쓰기"
            onSelect={() => go(() => navigate({ name: "write", secret: null }))}
          >
            <FilePlusIcon aria-hidden="true" />새 시크릿 쓰기
          </CommandItem>
        </CommandGroup>
      </CommandList>
    </Command>
  )
}
