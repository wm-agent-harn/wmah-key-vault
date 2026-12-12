import * as React from "react"

type InventoryExpansion = {
  // The keys of the groups open now.
  expanded: ReadonlySet<string>
  toggle: (key: string) => void
  // Opens exactly these groups (모두 펼치기 with every key, 모두 접기 with none).
  setExpanded: (keys: Iterable<string>) => void
}

const InventoryExpansionContext = React.createContext<
  InventoryExpansion | undefined
>(undefined)

/**
 * The inventory groups an operator has opened (#2, #6), in memory only — never in Web
 * Storage or the URL. App.tsx mounts it outside the keyed route boundary, so opening a
 * path and coming Back finds its group still open, and keys it by the operator, so every
 * sign-in starts with every group collapsed; signing out or reloading drops it.
 */
export function InventoryExpansionProvider({
  children,
}: {
  children: React.ReactNode
}) {
  const [expanded, setExpandedState] = React.useState<ReadonlySet<string>>(
    () => new Set()
  )
  const value = React.useMemo<InventoryExpansion>(
    () => ({
      expanded,
      toggle: (key) =>
        setExpandedState((previous) => {
          const next = new Set(previous)
          if (!next.delete(key)) next.add(key)
          return next
        }),
      setExpanded: (keys) => setExpandedState(new Set(keys)),
    }),
    [expanded]
  )
  return (
    <InventoryExpansionContext.Provider value={value}>
      {children}
    </InventoryExpansionContext.Provider>
  )
}

export function useInventoryExpansion(): InventoryExpansion {
  const context = React.useContext(InventoryExpansionContext)
  if (context === undefined) {
    throw new Error(
      "useInventoryExpansion must be used within an InventoryExpansionProvider"
    )
  }
  return context
}
