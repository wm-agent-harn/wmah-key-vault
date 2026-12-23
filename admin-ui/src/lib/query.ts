import { QueryClient } from "@tanstack/react-query"

import type { AuditFilters } from "@/lib/api"
import type { AuditRange } from "@/lib/audit-range"

// Every read this UI makes is recorded in the vault audit stream (inventory and detail
// reads emit list/inspect events), so reads are few. The overview and the inventory — one
// list plus one inspect per path each — are read the first time each is opened in a
// session, then only on a refresh button or after this UI's own write, activation or
// switch-off invalidates them (kv#73); until then they can lag a change made elsewhere,
// and both screens say so. Every query of those lists therefore sets two options:
// `staleTime: Infinity`, so opening a screen does not refetch, and `gcTime: Infinity`, so
// a list no screen is showing is not evicted either (TanStack's browser default drops it
// five minutes after the last observer leaves, and the next entry would read it again).
// Signing out and a 401 still empty the cache (session.tsx). A secret's detail — one
// inspect — is read every time its page
// opens, so a switch or rollback is decided on current versions. Nothing re-reads on its
// own: no focus or reconnect refetch, no interval, and no retry — a retried read is a
// second audit event.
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
  // Under the overview's key, so what invalidates the overview invalidates its counts too.
  // By the choice, not by the window it resolves to: the window is resolved by the read, so
  // the counts are as old as the rest of the overview, however often it is opened.
  overviewCounts: (range?: AuditRange) =>
    range === undefined
      ? (["overview", "counts"] as const)
      : (["overview", "counts", range] as const),
  inventory: ["inventory"] as const,
  // Under the inventory's key, so a change made here invalidates its 7일 활동 too.
  inventorySeries: ["inventory", "series"] as const,
  secret: (path: string) => ["secret", path] as const,
  secretAudit: (path: string) => ["secret-audit", path] as const,
  secretHistory: (path: string) => ["secret-history", path] as const,
  audit: (filters: AuditFilters) => ["audit", filters] as const,
  auditBuckets: (filters: AuditFilters, step: number) =>
    ["audit-buckets", filters, step] as const,
}
