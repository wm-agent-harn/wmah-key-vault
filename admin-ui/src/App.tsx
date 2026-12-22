import * as React from "react"
import { QueryClientProvider } from "@tanstack/react-query"

import { AppShell } from "@/components/app-shell"
import { ErrorAlert } from "@/components/error-alert"
import { InventoryExpansionProvider } from "@/components/inventory-expansion"
import { Spinner } from "@/components/ui/spinner"
import { Toaster } from "@/components/ui/toast"
import {
  ROUTE_CLIP_SIDE_OUTSET_PX,
  ROUTE_PENDING_ATTR,
  TOAST_TIMEOUT_MS,
} from "@/lib/constants"
import { createQueryClient } from "@/lib/query"
import { parseRoute, useHash, type Route } from "@/lib/route"
import { SessionProvider, useSessionContext } from "@/session"
import { AuditView } from "@/views/audit"
import { InventoryView } from "@/views/inventory"
import { LoginView } from "@/views/login"
import { OverviewView } from "@/views/overview"
import { SecretView } from "@/views/secret"
import { WriteView } from "@/views/write"

function Screen({ route }: { route: Route }) {
  switch (route.name) {
    case "overview":
      return <OverviewView />
    case "inventory":
      return <InventoryView />
    case "audit":
      return <AuditView link={route.link} />
    case "secret":
      return <SecretView secret={route.secret} />
    case "write":
      return <WriteView secret={route.secret} />
  }
}

/**
 * The signed-in app for one route. Memoised, so the urgent render of a navigation (the
 * hash has changed, the shown route not yet) stops here and the screen on show stays as it
 * is until the deferred render replaces it.
 */
const SignedInShell = React.memo(function SignedInShell({
  route,
  user,
}: {
  route: Route
  user: string
}) {
  return (
    // The open inventory groups outlive a screen's remount but not its operator.
    <InventoryExpansionProvider key={user}>
      <AppShell route={route}>
        {/* Keyed by the route so leaving a screen drops its local state (a typed value,
            a revealed one) rather than carrying it to the next secret. The boundary is the
            keyed element, so a route change is an exit of the old screen and an enter of
            the new one; nothing else in a screen animates through it (default none). */}
        <React.ViewTransition
          key={JSON.stringify(route)}
          enter="route-enter"
          exit="route-exit"
          default="none"
        >
          <Screen route={route} />
        </React.ViewTransition>
      </AppShell>
    </InventoryExpansionProvider>
  )
})

function Root() {
  const { state } = useSessionContext()
  // The hash is an external store, read urgently; the route on show trails it through
  // useDeferredValue, whose update renders in a transition lane, so React runs it as a
  // view transition — the store stays tear-free and every navigation, link, palette,
  // Back or typed hash, takes the same path.
  const hash = useHash()
  const shown = React.useDeferredValue(hash)
  const pending = hash !== shown
  const route = React.useMemo(() => parseRoute(shown), [shown])
  // Set in the urgent commit of a navigation, before the old screen can be captured, and
  // cleared in the commit that replaces it: index.css hides every SENSITIVE_ATTR node
  // under it, so no snapshot or held frame of the old screen shows a revealed value.
  // The same commit clips the screen being left (main's last child) to the part the window
  // shows: its view-transition snapshot is copied in the transition's first frame, and a
  // copy of a whole long screen held that frame. The clip is the element's own inline
  // style — no inherited property or selector, so nothing else's style is recomputed —
  // and what it hides is outside the window, so no frame looks different; to the sides it
  // leaves room for the cards' shadow. Both edges are
  // measured from the screen's top, the lower one at the window's foot: a screen that
  // grows shorter before it is captured (a revealed value dropped by the same hashchange)
  // keeps everything the window shows. A scroll in the moment before the capture is not
  // followed. A navigation superseded before it lands keeps the screen, and takes the
  // clip off.
  const clipped = React.useRef<HTMLElement | null>(null)
  React.useLayoutEffect(() => {
    document.documentElement.toggleAttribute(ROUTE_PENDING_ATTR, pending)
    if (pending) {
      const leaving = document.querySelector("main")?.lastElementChild
      if (leaving instanceof HTMLElement) {
        const box = leaving.getBoundingClientRect()
        const above = Math.max(0, -box.top)
        const foot = window.innerHeight - box.top
        leaving.style.clipPath = `inset(${above}px -${ROUTE_CLIP_SIDE_OUTSET_PX}px calc(100% - ${foot}px) -${ROUTE_CLIP_SIDE_OUTSET_PX}px)`
        clipped.current = leaving
      }
    } else if (clipped.current !== null) {
      clipped.current.style.removeProperty("clip-path")
      clipped.current = null
    }
  }, [pending])
  switch (state.status) {
    case "loading":
      return (
        <div className="flex min-h-svh items-center justify-center gap-2 text-sm text-muted-foreground">
          <Spinner /> 세션 확인 중
        </div>
      )
    case "failed":
      return (
        <main className="mx-auto max-w-md p-4">
          <ErrorAlert error={state.error} />
        </main>
      )
    case "signed-out":
      return <LoginView reason={state.reason} />
    case "signed-in":
      return <SignedInShell route={route} user={state.session.user} />
  }
}

export function App() {
  const [queryClient] = React.useState(createQueryClient)
  return (
    <QueryClientProvider client={queryClient}>
      <Toaster timeout={TOAST_TIMEOUT_MS}>
        <SessionProvider queryClient={queryClient}>
          <Root />
        </SessionProvider>
      </Toaster>
    </QueryClientProvider>
  )
}

export default App
