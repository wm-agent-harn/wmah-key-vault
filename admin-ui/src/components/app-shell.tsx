import * as React from "react"
import {
  KeyRoundIcon,
  LogOutIcon,
  SearchIcon,
  TriangleAlertIcon,
} from "lucide-react"

import {
  CommandPalette,
  usePaletteShortcut,
} from "@/components/command-palette"
import { ErrorAlert } from "@/components/error-alert"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Kbd, KbdGroup } from "@/components/ui/kbd"
import { Separator } from "@/components/ui/separator"
import { routeHref, type Route } from "@/lib/route"
import { cn } from "@/lib/utils"
import { useSession, useSessionContext } from "@/session"

const NAV: { label: string; route: Route }[] = [
  { label: "개요", route: { name: "overview" } },
  { label: "인벤토리", route: { name: "inventory" } },
  { label: "쓰기", route: { name: "write", secret: null } },
  { label: "감사", route: { name: "audit" } },
]

function navActive(current: Route, item: Route): boolean {
  if (item.name === "inventory")
    return current.name === "inventory" || current.name === "secret"
  return current.name === item.name
}

export function AppShell({
  route,
  children,
}: {
  route: Route
  children: React.ReactNode
}) {
  const session = useSession()
  const { keyBanner, signOut } = useSessionContext()
  const [paletteOpen, setPaletteOpen] = React.useState(false)
  const [signOutError, setSignOutError] = React.useState<unknown>(null)
  const openPalette = React.useCallback(() => setPaletteOpen(true), [])
  usePaletteShortcut(openPalette)

  async function handleSignOut() {
    setSignOutError(null)
    try {
      await signOut()
    } catch (caught) {
      setSignOutError(caught)
    }
  }

  return (
    <div className="flex min-h-svh flex-col">
      <header className="border-b bg-background">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-3 px-4 py-3">
          <a
            href={routeHref({ name: "overview" })}
            className="flex items-center gap-2 font-medium"
          >
            <KeyRoundIcon aria-hidden="true" />
            Vault 관리
          </a>
          <Badge
            variant="outline"
            data-testid="key-prefix"
            title="Redis key prefix"
          >
            prefix <span className="font-mono">{session.key_prefix}</span>
          </Badge>
          <Separator orientation="vertical" className="h-5" />
          <nav aria-label="주 메뉴" className="flex items-center gap-1">
            {NAV.map((item) => {
              const active = navActive(route, item.route)
              return (
                <a
                  key={item.label}
                  href={routeHref(item.route)}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "rounded-md px-2 py-1 text-sm hover:bg-muted",
                    active
                      ? "bg-muted font-medium text-foreground"
                      : "text-muted-foreground"
                  )}
                >
                  {item.label}
                </a>
              )
            })}
          </nav>
          <div className="ml-auto flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={openPalette}
              aria-keyshortcuts="Meta+K Control+K"
            >
              <SearchIcon data-icon="inline-start" />
              경로 검색
              <KbdGroup>
                <Kbd>⌘</Kbd>
                <Kbd>K</Kbd>
              </KbdGroup>
            </Button>
            <span className="text-sm" data-testid="signed-in-user">
              {session.user}
            </span>
            <Button variant="ghost" size="sm" onClick={handleSignOut}>
              <LogOutIcon data-icon="inline-start" />
              로그아웃
            </Button>
          </div>
        </div>
      </header>
      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-4 p-4">
        {keyBanner && (
          <Alert variant="destructive" role="alert" data-testid="key-banner">
            <TriangleAlertIcon />
            <AlertTitle>{keyBanner.title}</AlertTitle>
            <AlertDescription>{keyBanner.detail}</AlertDescription>
          </Alert>
        )}
        {signOutError !== null && <ErrorAlert error={signOutError} />}
        {children}
      </main>
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
    </div>
  )
}
