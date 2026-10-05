import * as React from "react"
import type { QueryClient } from "@tanstack/react-query"

import {
  ApiClient,
  ApiError,
  describeApiError,
  type ErrorDescription,
} from "@/lib/api"
import type { Session } from "@/lib/api-types"

type SessionState =
  | { status: "loading" }
  | { status: "failed"; error: unknown }
  | { status: "signed-out"; reason: "initial" | "expired" | "signed-out" }
  | { status: "signed-in"; session: Session }

type SessionApi = {
  api: ApiClient
  adopt: (session: Session) => void
  signOut: () => Promise<void>
}

type SessionContextValue = SessionApi & {
  state: SessionState
  // Shown under the header once a keyed operation is refused for want of the master key.
  keyBanner: ErrorDescription | null
}

const SessionContext = React.createContext<SessionContextValue | undefined>(
  undefined
)

/**
 * The API client and the session it signs requests with. The session (and so the CSRF
 * token) is held in memory here, outside React state the client could read stale — it is
 * re-read from the backend, never stored.
 */
function createSessionApi(
  queryClient: QueryClient,
  setState: React.Dispatch<React.SetStateAction<SessionState>>,
  setKeyBanner: React.Dispatch<React.SetStateAction<ErrorDescription | null>>
): SessionApi {
  let current: Session | null = null

  const adopt = (session: Session) => {
    if (current !== null && current.user !== session.user) queryClient.clear()
    current = session
    setState({ status: "signed-in", session })
  }

  const api: ApiClient = new ApiClient({
    csrf: () => current?.csrf ?? null,
    onUnauthenticated: () => {
      current = null
      queryClient.clear()
      setState((previous) => ({
        status: "signed-out",
        reason: previous.status === "loading" ? "initial" : "expired",
      }))
    },
    onCsrfRejected: async () => {
      adopt(await api.readSession())
    },
    onMasterKeyUnavailable: (error) => setKeyBanner(describeApiError(error)),
  })

  const signOut = async () => {
    await api.signOut()
    current = null
    queryClient.clear()
    setKeyBanner(null)
    setState({ status: "signed-out", reason: "signed-out" })
  }

  return { api, adopt, signOut }
}

export function SessionProvider({
  queryClient,
  children,
}: {
  queryClient: QueryClient
  children: React.ReactNode
}) {
  const [state, setState] = React.useState<SessionState>({ status: "loading" })
  const [keyBanner, setKeyBanner] = React.useState<ErrorDescription | null>(
    null
  )
  const [sessionApi] = React.useState(() =>
    createSessionApi(queryClient, setState, setKeyBanner)
  )

  React.useEffect(() => {
    let cancelled = false
    sessionApi.api.readSession().then(
      (session) => {
        if (!cancelled) sessionApi.adopt(session)
      },
      (error: unknown) => {
        // 401 already moved the state to signed-out through onUnauthenticated.
        if (
          cancelled ||
          (error instanceof ApiError && error.code === "unauthenticated")
        )
          return
        setState({ status: "failed", error })
      }
    )
    return () => {
      cancelled = true
    }
  }, [sessionApi])

  const value = React.useMemo(
    () => ({ ...sessionApi, state, keyBanner }),
    [sessionApi, state, keyBanner]
  )
  return (
    <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
  )
}

export function useSessionContext(): SessionContextValue {
  const context = React.useContext(SessionContext)
  if (context === undefined) {
    throw new Error("useSessionContext must be used within a SessionProvider")
  }
  return context
}

export function useApi(): ApiClient {
  return useSessionContext().api
}

/** The signed-in session; only rendered under the signed-in shell. */
export function useSession(): Session {
  const { state } = useSessionContext()
  if (state.status !== "signed-in") {
    throw new Error("useSession is only available while signed in")
  }
  return state.session
}
