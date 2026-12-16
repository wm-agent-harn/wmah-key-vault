import * as React from "react"
import {
  FilePlusIcon,
  KeyRoundIcon,
  LogOutIcon,
  SearchIcon,
  TriangleAlertIcon,
} from "lucide-react"

import { ErrorAlert } from "@/components/error-alert"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button, buttonVariants } from "@/components/ui/button"
import { Kbd, KbdGroup } from "@/components/ui/kbd"
import { usePaletteShortcut } from "@/lib/palette-shortcut"
import { mainWidthFor, routeHref, type Route } from "@/lib/route"
import { cn } from "@/lib/utils"
import { useSession, useSessionContext } from "@/session"

type PaletteComponent =
  typeof import("@/components/command-palette").CommandPalette

// The connection dropped, or a deploy since this page was opened replaced the hashed files.
// Only a reload helps either way: a browser remembers a failed import() for as long as the
// page lives and does not ask again (measured on Chromium 153).
const PALETTE_LOAD_FAILED =
  "경로 검색을 불러오지 못했습니다. 화면을 새로고침한 뒤 다시 여세요."

// Places only. Writing a secret is an action, so it is the primary button above these.
const NAV: { label: string; route: Route }[] = [
  { label: "개요", route: { name: "overview" } },
  { label: "인벤토리", route: { name: "inventory" } },
  { label: "감사", route: { name: "audit" } },
]

function navActive(current: Route, item: Route): boolean {
  // A secret's page and a new version of it are both inside the inventory.
  if (item.name === "inventory")
    return (
      current.name === "inventory" ||
      current.name === "secret" ||
      (current.name === "write" && current.secret !== null)
    )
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
  const [Palette, setPalette] = React.useState<PaletteComponent | null>(null)
  const [paletteOpen, setPaletteOpen] = React.useState(false)
  const [paletteError, setPaletteError] = React.useState<unknown>(null)
  const [signOutError, setSignOutError] = React.useState<unknown>(null)
  // The palette and its libraries are a tenth of the JS and no screen shows them, so they
  // are fetched the first time it is opened (vite.config.ts); the browser keeps them.
  const openPalette = React.useCallback(async () => {
    setPaletteError(null)
    try {
      const { CommandPalette } = await import("@/components/command-palette")
      setPalette(() => CommandPalette)
      setPaletteOpen(true)
    } catch (cause) {
      setPaletteError(new Error(PALETTE_LOAD_FAILED, { cause }))
    }
  }, [])
  usePaletteShortcut(openPalette)

  async function handleSignOut() {
    setSignOutError(null)
    try {
      await signOut()
    } catch (caught) {
      setSignOutError(caught)
    }
  }

  const writingNew = route.name === "write" && route.secret === null
  return (
    <div className="flex min-h-svh flex-col md:flex-row">
      <header className="border-b bg-sidebar text-sidebar-foreground md:sticky md:top-0 md:h-svh md:w-56 md:shrink-0 md:overflow-y-auto md:border-r md:border-b-0">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 md:h-full md:flex-col md:flex-nowrap md:items-stretch md:gap-3 md:px-0 md:py-5">
          <div className="flex items-baseline gap-3 md:flex-col md:gap-1 md:px-4">
            <a
              href={routeHref({ name: "overview" })}
              className="flex items-center gap-2 font-medium"
            >
              <KeyRoundIcon aria-hidden="true" className="size-4" />
              Vault 관리
            </a>
            <span
              className="text-xs text-muted-foreground"
              data-testid="key-prefix"
              title="Redis key prefix"
            >
              prefix <span className="font-mono">{session.key_prefix}</span>
            </span>
          </div>
          <div className="flex flex-wrap gap-2 md:flex-col md:px-4">
            {/* A link that looks like the primary button: it goes to a screen, so it keeps
                the link role (Base UI's Button would announce it as a button). */}
            <a
              href={routeHref({ name: "write", secret: null })}
              aria-current={writingNew ? "page" : undefined}
              className={cn(
                buttonVariants({ size: "sm" }),
                "aria-[current=page]:underline aria-[current=page]:decoration-2 aria-[current=page]:underline-offset-4 md:justify-start"
              )}
            >
              <FilePlusIcon data-icon="inline-start" />새 시크릿
            </a>
            <Button
              variant="outline"
              size="sm"
              onClick={openPalette}
              aria-keyshortcuts="Meta+K Control+K"
              className="md:justify-start"
            >
              <SearchIcon data-icon="inline-start" />
              경로 검색
              <KbdGroup className="md:ml-auto">
                <Kbd>⌘</Kbd>
                <Kbd>K</Kbd>
              </KbdGroup>
            </Button>
          </div>
          <nav aria-label="주 메뉴" className="flex md:flex-col">
            {NAV.map((item) => {
              const active = navActive(route, item.route)
              return (
                <a
                  key={item.label}
                  href={routeHref(item.route)}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "border-b-2 border-transparent px-3 py-2 text-sm hover:bg-sidebar-accent md:border-b-0 md:border-l-3 md:px-4",
                    active
                      ? "border-primary bg-background font-medium text-foreground"
                      : "text-muted-foreground"
                  )}
                >
                  {item.label}
                </a>
              )
            })}
          </nav>
          <div className="ml-auto flex items-center gap-2 md:mt-auto md:ml-0 md:flex-col md:items-stretch md:px-4">
            <span className="text-sm" data-testid="signed-in-user">
              {session.user}
            </span>
            <Button
              variant="ghost"
              size="sm"
              onClick={handleSignOut}
              className="md:justify-start"
            >
              <LogOutIcon data-icon="inline-start" />
              로그아웃
            </Button>
          </div>
        </div>
      </header>
      {/* The width follows the route on show, so it changes in the commit that changes
          the screen; nothing is keyed by it. */}
      <main
        data-main-width={mainWidthFor(route)}
        className="flex w-full max-w-6xl min-w-0 flex-1 flex-col gap-5 p-4 data-[main-width=wide]:max-w-main-wide md:p-8"
      >
        {keyBanner && (
          <Alert
            variant={keyBanner.variant}
            role="alert"
            data-testid="key-banner"
          >
            <TriangleAlertIcon />
            <AlertTitle>{keyBanner.title}</AlertTitle>
            <AlertDescription>{keyBanner.detail}</AlertDescription>
          </Alert>
        )}
        {signOutError !== null && <ErrorAlert error={signOutError} />}
        {paletteError !== null && <ErrorAlert error={paletteError} />}
        {/* The screen stays main's last child: a navigation clips it there (App.tsx). */}
        {children}
      </main>
      {Palette !== null && (
        <Palette open={paletteOpen} onOpenChange={setPaletteOpen} />
      )}
    </div>
  )
}
