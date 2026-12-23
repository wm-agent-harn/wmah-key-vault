import * as React from "react"
import { cn } from "cn"

function Table({
  className,
  scrollLabel,
  density = "default",
  ...props
}: React.ComponentProps<"table"> & {
  // A wide table scrolls sideways; naming the region makes that scroll area a keyboard
  // stop (WCAG scrollable-region-focusable).
  scrollLabel?: string
  // Row height: 40px by default, 32px for long scanned lists such as the audit log
  // (IBM Carbon data-table sizes md and sm).
  density?: "default" | "compact"
}) {
  // The edges of a named region that columns lie past. Nothing else says the table goes
  // on: a browser may draw no scroll bar until it is scrolled, and the lane's headless
  // Chromium draws none (#126).
  const region = React.useRef<HTMLDivElement>(null)
  const [hidden, setHidden] = React.useState({ start: false, end: false })
  React.useEffect(() => {
    const element = region.current
    if (!scrollLabel || element === null) return
    const measure = () => {
      // scrollLeft can stop a fraction of a pixel short of an end; less than a pixel hides
      // no column.
      const start = element.scrollLeft >= 1
      const end =
        element.scrollWidth - element.clientWidth - element.scrollLeft >= 1
      setHidden((previous) =>
        previous.start === start && previous.end === end
          ? previous
          : { start, end }
      )
    }
    // The region's width follows the window and the table's its rows: either moves an
    // edge. An observer reports each size once when it starts, so this measures at mount.
    const resize = new ResizeObserver(measure)
    resize.observe(element)
    for (const child of element.children) resize.observe(child)
    element.addEventListener("scroll", measure, { passive: true })
    return () => {
      resize.disconnect()
      element.removeEventListener("scroll", measure)
    }
  }, [scrollLabel])

  const container = (
    <div
      ref={region}
      data-slot="table-container"
      className="relative w-full overflow-x-auto focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      {...(scrollLabel
        ? { role: "region", "aria-label": scrollLabel, tabIndex: 0 }
        : {})}
    >
      <table
        data-slot="table"
        data-density={density}
        className={cn("w-full caption-bottom text-sm tabular-nums", className)}
        {...props}
      />
    </div>
  )
  if (!scrollLabel) return container
  // The cues lie over the region rather than in it, where they would scroll away with the
  // table, and after it, so they are drawn over every cell, the header's own background
  // included. Their frame keeps them inside the region's border and corners (index.css).
  // Each is a shade of --overlay, the theme's dimming of what lies under something (the
  // dialogs' backdrop), set for light and for dark. They show and go with no transition,
  // so nothing moves under reduced motion either. They are decorative: out of the
  // accessibility tree, no focus, and every pointer event goes through to the table. The
  // wrapper is as wide as the region was and, like a scroll container, may shrink below
  // the table in a flex or grid track.
  return (
    <div data-slot="table-scroll" className="relative w-full min-w-0">
      {container}
      <div
        aria-hidden="true"
        data-slot="scroll-cues"
        className="pointer-events-none absolute inset-0 overflow-hidden"
      >
        {hidden.start && (
          <div
            data-slot="scroll-cue"
            data-edge="start"
            className="absolute inset-y-0 left-0 w-6 bg-linear-to-r from-overlay"
          />
        )}
        {hidden.end && (
          <div
            data-slot="scroll-cue"
            data-edge="end"
            className="absolute inset-y-0 right-0 w-6 bg-linear-to-l from-overlay"
          />
        )}
      </div>
    </div>
  )
}

function TableHeader({ className, ...props }: React.ComponentProps<"thead">) {
  return (
    <thead
      data-slot="table-header"
      className={cn("[&_tr]:border-b", className)}
      {...props}
    />
  )
}

function TableBody({ className, ...props }: React.ComponentProps<"tbody">) {
  return (
    <tbody
      data-slot="table-body"
      className={cn("[&_tr:last-child]:border-0", className)}
      {...props}
    />
  )
}

function TableFooter({ className, ...props }: React.ComponentProps<"tfoot">) {
  return (
    <tfoot
      data-slot="table-footer"
      className={cn(
        "border-t bg-muted/50 font-medium [&>tr]:last:border-b-0",
        className
      )}
      {...props}
    />
  )
}

function TableRow({ className, ...props }: React.ComponentProps<"tr">) {
  return (
    <tr
      data-slot="table-row"
      className={cn(
        "border-b transition-colors hover:bg-muted/50 has-aria-expanded:bg-muted/50 data-[state=selected]:bg-muted",
        className
      )}
      {...props}
    />
  )
}

function TableHead({ className, ...props }: React.ComponentProps<"th">) {
  return (
    <th
      data-slot="table-head"
      className={cn(
        "h-10 bg-muted px-3 text-left align-middle font-medium whitespace-nowrap text-foreground in-data-[density=compact]:h-8 [&:has([role=checkbox])]:pr-0",
        className
      )}
      {...props}
    />
  )
}

function TableCell({ className, ...props }: React.ComponentProps<"td">) {
  return (
    <td
      data-slot="table-cell"
      className={cn(
        "h-10 px-3 py-1.5 align-middle whitespace-nowrap in-data-[density=compact]:h-8 in-data-[density=compact]:py-1 [&:has([role=checkbox])]:pr-0",
        className
      )}
      {...props}
    />
  )
}

function TableCaption({
  className,
  ...props
}: React.ComponentProps<"caption">) {
  return (
    <caption
      data-slot="table-caption"
      className={cn("py-3 text-sm text-muted-foreground", className)}
      {...props}
    />
  )
}

export {
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableCell,
  TableCaption,
}
