import { Status } from "@/components/status"
import { eventLabel, eventStatus } from "@/lib/audit-events"
import { formatReadStamp, formatTimestamp } from "@/lib/format"
import { routeHref, secretRefFromPath } from "@/lib/route"

export type ListedEvent = {
  key: string
  occurred_at: string
  event_type: string
  operation: string | null
  // What the event names: a path, a list's prefix, or neither (a list of everything).
  path: string | null
  prefix: string | null
  version: string | null
  actor: string | null
  provenance: string | null
}

/**
 * Audit events in a narrow card, newest first: what happened and who, when, and on which
 * path. Times are the clock on the day of the read (`readAt`) and the whole stamp before it;
 * the zone is the card's to say.
 */
export function EventList({
  events,
  readAt,
  linkPaths = false,
}: {
  events: readonly ListedEvent[]
  readAt: number
  // A link to the path's page: opening it is an inspect, recorded like any other.
  linkPaths?: boolean
}) {
  return (
    <ol className="flex flex-col">
      {events.map((event) => {
        const status = eventStatus(event)
        const label = eventLabel(event)
        return (
          <li
            key={event.key}
            data-event={event.event_type}
            className="flex flex-col gap-0.5 border-t border-border py-2 text-sm first:border-t-0 first:pt-0 last:pb-0"
          >
            <span className="flex flex-wrap items-baseline justify-between gap-x-3">
              <span className="flex items-baseline gap-2">
                {status === null ? (
                  <span className="font-medium">{label}</span>
                ) : (
                  <Status kind={status}>{label}</Status>
                )}
                <span className="text-muted-foreground">
                  {event.actor ?? event.provenance ?? "—"}
                </span>
              </span>
              <time
                dateTime={event.occurred_at}
                title={formatTimestamp(event.occurred_at)}
                className="text-muted-foreground tabular-nums"
              >
                {formatReadStamp(Date.parse(event.occurred_at), readAt)}
              </time>
            </span>
            <span className="font-mono wrap-anywhere">
              {event.path === null ? (
                event.prefix ? (
                  `${event.prefix}/*`
                ) : (
                  "(전체)"
                )
              ) : linkPaths ? (
                <a
                  className="underline-offset-4 hover:underline"
                  href={routeHref({
                    name: "secret",
                    secret: secretRefFromPath(event.path),
                  })}
                >
                  {event.path}
                </a>
              ) : (
                event.path
              )}
              {event.version && (
                <span className="text-muted-foreground"> {event.version}</span>
              )}
            </span>
          </li>
        )
      })}
    </ol>
  )
}
