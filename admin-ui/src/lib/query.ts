import { QueryClient } from "@tanstack/react-query"

import type { AuditFilters } from "@/lib/api"

// Every read this UI makes is recorded in the vault audit stream (inventory and detail
// reads emit list/inspect events), so a read happens only when the operator opens a
// screen or presses a refresh button. Nothing re-reads on its own: no focus or reconnect
// refetch, no interval, and no retry — a retried read is a second audit event.
export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        refetchInterval: false,
        retry: false,
      },
    },
  })
}

export const queryKeys = {
  overview: ["overview"] as const,
  inventory: ["inventory"] as const,
  secret: (path: string) => ["secret", path] as const,
  secretAudit: (path: string) => ["secret-audit", path] as const,
  audit: (filters: AuditFilters) => ["audit", filters] as const,
}
