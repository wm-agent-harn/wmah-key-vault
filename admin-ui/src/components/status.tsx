import type * as React from "react"
import {
  CircleCheckIcon,
  CircleIcon,
  CircleSlashIcon,
  ContrastIcon,
  DiamondIcon,
  MinusIcon,
  SquareIcon,
  TriangleAlertIcon,
  type LucideIcon,
} from "lucide-react"

import { cn } from "@/lib/utils"

/**
 * Every state on screen is shape, colour and words together — never colour alone (IBM
 * Carbon's status-indicator pattern). Red is for risk only: a path with no active
 * version is a state, not a danger, so it is a grey slashed circle. Each kind has its own
 * glyph, except `ok`, which shares `active`'s filled check: both mean good.
 */
export type StatusKind =
  | "active" // the version the activation pointer names
  | "previous" // the version a rollback would return to
  | "pending" // written, never activated
  | "past" // activated once, no longer
  | "off" // no active version at all
  | "ok"
  | "warning"
  | "risk"
  | "neutral"

// `filled`: the disc takes the tone and the check is cut out of it in the page colour.
export const KINDS: Record<
  StatusKind,
  { icon: LucideIcon; tone: string; filled?: true }
> = {
  active: { icon: CircleCheckIcon, tone: "text-success", filled: true },
  previous: { icon: ContrastIcon, tone: "text-link" },
  pending: { icon: CircleIcon, tone: "text-muted-foreground" },
  past: { icon: MinusIcon, tone: "text-muted-foreground" },
  off: { icon: CircleSlashIcon, tone: "text-muted-foreground" },
  ok: { icon: CircleCheckIcon, tone: "text-success", filled: true },
  warning: { icon: DiamondIcon, tone: "text-warning" },
  risk: { icon: TriangleAlertIcon, tone: "text-destructive" },
  neutral: { icon: SquareIcon, tone: "text-muted-foreground" },
}

export function Status({
  kind,
  className,
  children,
  ...props
}: React.ComponentProps<"span"> & { kind: StatusKind }) {
  const { icon: Icon, tone, filled } = KINDS[kind]
  return (
    <span
      data-slot="status"
      data-status={kind}
      className={cn(
        "inline-flex items-center gap-1.5 font-sans font-medium whitespace-nowrap",
        tone,
        className
      )}
      {...props}
    >
      <Icon
        aria-hidden="true"
        className={cn(
          "size-4 shrink-0",
          filled && "fill-current [&>path]:stroke-background"
        )}
      />
      <span>{children}</span>
    </span>
  )
}
