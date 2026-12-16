import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { FilePlusIcon, KeyRoundIcon } from "lucide-react"

import { ErrorAlert } from "@/components/error-alert"
import { Status } from "@/components/status"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import { Spinner } from "@/components/ui/spinner"
import { PALETTE_PLACEHOLDER, PALETTE_SEARCH_LABEL } from "@/lib/constants"
import { queryKeys } from "@/lib/query"
import { navigate, secretRefFromPath } from "@/lib/route"
import { useApi } from "@/session"

/** Mounted only while the palette is open: the dialog unmounts its content when closed. */
export function PaletteContent({
  go,
  autoFocus,
  initialSearch,
}: {
  /** Closes the dialog, then runs the choice. */
  go: (run: () => void) => void
  autoFocus: boolean
  /** What was typed before this came. */
  initialSearch: string
}) {
  const [search, setSearch] = React.useState(initialSearch)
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
        autoFocus={autoFocus}
        value={search}
        onValueChange={setSearch}
        placeholder={PALETTE_PLACEHOLDER}
        aria-label={PALETTE_SEARCH_LABEL}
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
                  <Status kind="warning">자기 시크릿</Status>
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
