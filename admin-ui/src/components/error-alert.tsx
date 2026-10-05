import { CircleAlertIcon } from "lucide-react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { ApiError, describeApiError } from "@/lib/api"

/** A refused or failed request, described for the operator. Never echoes request data. */
export function ErrorAlert({ error }: { error: unknown }) {
  if (error instanceof ApiError) {
    const description = describeApiError(error)
    return (
      <Alert
        variant="destructive"
        data-error-kind={description.kind}
        data-error-code={error.code}
      >
        <CircleAlertIcon />
        <AlertTitle>{description.title}</AlertTitle>
        <AlertDescription>{description.detail}</AlertDescription>
      </Alert>
    )
  }
  return (
    <Alert variant="destructive" data-error-kind="client">
      <CircleAlertIcon />
      <AlertTitle>요청을 처리하지 못했습니다</AlertTitle>
      <AlertDescription>
        {error instanceof Error ? error.message : String(error)}
      </AlertDescription>
    </Alert>
  )
}
