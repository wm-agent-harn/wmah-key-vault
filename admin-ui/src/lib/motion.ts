import * as React from "react"

import { CONTENT_ENTER_ATTR } from "@/lib/constants"

const ENTER = { [CONTENT_ENTER_ATTR]: "" }
const STILL = {}

/**
 * Skeleton release: content that replaces its skeleton fades in over --motion-content-in (index.css).
 * Whether the screen opened on a skeleton is taken when it mounts, so content that a
 * remount finds in the cache shows at once, without a fade. Spread what it returns on the
 * element that takes the skeleton's place.
 */
export function useEnterAfterLoad(loading: boolean): Record<string, string> {
  const [openedLoading] = React.useState(loading)
  return openedLoading ? ENTER : STILL
}
