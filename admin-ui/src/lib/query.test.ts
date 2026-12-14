import { describe, expect, it } from "vitest"

import { createQueryClient, queryKeys } from "@/lib/query"

// The app's own QueryClient, no component: what a write, an activation or a switch-off
// invalidates (they all name queryKeys.inventory) must reach the inventory's series.
describe("query keys", () => {
  it("invalidates the inventory's series with the inventory, and not with the overview", async () => {
    const client = createQueryClient()
    client.setQueryData(queryKeys.inventory, { secrets: [] })
    client.setQueryData(queryKeys.inventorySeries, { paths: [] })
    const invalidated = () =>
      client.getQueryState(queryKeys.inventorySeries)?.isInvalidated

    await client.invalidateQueries({ queryKey: queryKeys.overview })
    expect(invalidated()).toBe(false)
    await client.invalidateQueries({ queryKey: queryKeys.inventory })
    expect(invalidated()).toBe(true)
    expect(client.getQueryState(queryKeys.inventory)?.isInvalidated).toBe(true)
  })
})
