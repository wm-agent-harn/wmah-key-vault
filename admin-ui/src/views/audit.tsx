import * as React from "react"
import { useInfiniteQuery } from "@tanstack/react-query"
import { SearchIcon } from "lucide-react"

import { AuditTable } from "@/components/audit-table"
import { ErrorAlert } from "@/components/error-alert"
import { PageHeader, RefreshButton } from "@/components/page-header"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { EMPTY_AUDIT_FILTERS, type AuditFilters } from "@/lib/api"
import { AUDIT_PAGE_SIZE, DISPLAY_TIME_ZONE_LABEL } from "@/lib/constants"
import { queryKeys } from "@/lib/query"
import { useApi } from "@/session"

const ANY = "__any__"

// The values the vault writes into these columns (wm_runtime_vault/store.py).
const CHOICES = {
  action: [
    "read_access",
    "secret_write",
    "secret_activate",
    "secret_deactivate",
    "secret_delete",
    "permission_denied",
    "decrypt_failure",
  ],
  operation: [
    "list",
    "inspect",
    "read",
    "reveal",
    "write",
    "activate",
    "deactivate",
    "delete",
  ],
  result: ["ok", "authorized", "denied", "decrypt_failed"],
} as const

type ChoiceField = keyof typeof CHOICES
type TextField = "env" | "service" | "path" | "actor"

const TEXT_FIELDS: { name: TextField; label: string; placeholder: string }[] = [
  { name: "env", label: "env", placeholder: "prod" },
  { name: "service", label: "service", placeholder: "wmah-data" },
  { name: "path", label: "path", placeholder: "env/service/NAME" },
  { name: "actor", label: "actor", placeholder: "운영자 이름" },
]

const CHOICE_LABELS: Record<ChoiceField, string> = {
  action: "action (event_type)",
  operation: "operation",
  result: "result (outcome)",
}

function ChoiceSelect({
  field,
  value,
  onChange,
}: {
  field: ChoiceField
  value: string
  onChange: (value: string) => void
}) {
  const items = [
    { label: "전체", value: ANY },
    ...CHOICES[field].map((choice) => ({ label: choice, value: choice })),
  ]
  return (
    <Field>
      <FieldLabel id={`audit-${field}-label`}>
        {CHOICE_LABELS[field]}
      </FieldLabel>
      <Select
        items={items}
        value={value || ANY}
        onValueChange={(next) =>
          onChange(next === ANY || next === null ? "" : String(next))
        }
      >
        <SelectTrigger
          className="w-full"
          aria-labelledby={`audit-${field}-label`}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {items.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </Field>
  )
}

export function AuditView() {
  const api = useApi()
  const [draft, setDraft] = React.useState<AuditFilters>(EMPTY_AUDIT_FILTERS)
  const [applied, setApplied] =
    React.useState<AuditFilters>(EMPTY_AUDIT_FILTERS)
  const search = useInfiniteQuery({
    queryKey: queryKeys.audit(applied),
    queryFn: ({ pageParam }) =>
      api.audit(applied, { limit: AUDIT_PAGE_SIZE, cursor: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.next_cursor,
  })

  function set(name: keyof AuditFilters, value: string) {
    setDraft((previous) => ({ ...previous, [name]: value }))
  }

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setApplied(draft)
  }

  function reset() {
    setDraft(EMPTY_AUDIT_FILTERS)
    setApplied(EMPTY_AUDIT_FILTERS)
  }

  const items = search.data?.pages.flatMap((page) => page.items) ?? []
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="감사"
        description="PostgreSQL 감사 투영 검색 — 최신순, keyset 페이지."
      >
        <RefreshButton
          onRefresh={() => search.refetch()}
          fetching={search.isFetching}
          readAt={search.dataUpdatedAt}
        />
      </PageHeader>
      <Card>
        <CardContent>
          <form
            onSubmit={submit}
            aria-label="감사 필터"
            className="flex flex-col gap-4"
          >
            <FieldGroup>
              <div className="grid gap-4 md:grid-cols-4">
                {TEXT_FIELDS.map((field) => (
                  <Field key={field.name}>
                    <FieldLabel htmlFor={`audit-${field.name}`}>
                      {field.label}
                    </FieldLabel>
                    <Input
                      id={`audit-${field.name}`}
                      value={draft[field.name]}
                      placeholder={field.placeholder}
                      onChange={(event) => set(field.name, event.target.value)}
                    />
                  </Field>
                ))}
                {(Object.keys(CHOICES) as ChoiceField[]).map((field) => (
                  <ChoiceSelect
                    key={field}
                    field={field}
                    value={draft[field]}
                    onChange={(value) => set(field, value)}
                  />
                ))}
                <Field>
                  <FieldLabel htmlFor="audit-since">
                    since (이후, {DISPLAY_TIME_ZONE_LABEL})
                  </FieldLabel>
                  <Input
                    id="audit-since"
                    type="datetime-local"
                    value={draft.since}
                    onChange={(event) => set("since", event.target.value)}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="audit-until">
                    until (이전, {DISPLAY_TIME_ZONE_LABEL})
                  </FieldLabel>
                  <Input
                    id="audit-until"
                    type="datetime-local"
                    value={draft.until}
                    onChange={(event) => set("until", event.target.value)}
                  />
                </Field>
              </div>
            </FieldGroup>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={reset}>
                초기화
              </Button>
              <Button type="submit">
                <SearchIcon data-icon="inline-start" />
                검색
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
      {search.isPending && <Skeleton className="h-48 w-full" />}
      {search.isError && <ErrorAlert error={search.error} />}
      {search.isSuccess && (
        <>
          <p className="text-sm text-muted-foreground">
            <span data-testid="audit-row-count">{items.length}</span>건 표시
            {search.hasNextPage ? " · 더 있음" : " · 끝"}
          </p>
          {items.length > 0 && <AuditTable items={items} />}
          {search.hasNextPage && (
            <div className="flex justify-center">
              <Button
                variant="outline"
                onClick={() => search.fetchNextPage()}
                disabled={search.isFetchingNextPage}
              >
                {search.isFetchingNextPage && (
                  <Spinner data-icon="inline-start" />
                )}
                더 보기
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
