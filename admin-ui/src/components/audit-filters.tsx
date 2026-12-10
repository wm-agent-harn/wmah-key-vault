import * as React from "react"
import { PlusIcon, SearchIcon, XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { EMPTY_AUDIT_FILTERS, type AuditFilters } from "@/lib/api"
import {
  appliedConditions,
  checkCustomRange,
  type AuditRange,
  type AuditWindow,
  type ConditionField,
  type RangeProblem,
} from "@/lib/audit-range"
import {
  AUDIT_DEFAULT_PRESET,
  AUDIT_PRESETS,
  DISPLAY_TIME_ZONE_LABEL,
} from "@/lib/constants"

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

/**
 * The window (presets or 직접 지정) and the conditions (chips, edited through "필터 추가").
 * Nothing here searches by itself: every change goes through `onApply`, which resolves the
 * window at that moment.
 */
export function AuditFilterBar({
  appliedWindow,
  conditions,
  onApply,
}: {
  appliedWindow: AuditWindow
  conditions: AuditFilters
  onApply: (range: AuditRange, conditions: AuditFilters) => void
}) {
  const custom =
    appliedWindow.range.kind === "custom" ? appliedWindow.range : null
  const [customOpen, setCustomOpen] = React.useState(custom !== null)
  const [sinceLocal, setSinceLocal] = React.useState(custom?.sinceLocal ?? "")
  const [untilLocal, setUntilLocal] = React.useState(custom?.untilLocal ?? "")
  // Why the last 기간 적용 was refused, per field; nothing was searched.
  const [problems, setProblems] = React.useState<RangeProblem[]>([])
  const [editorOpen, setEditorOpen] = React.useState(false)
  const [draft, setDraft] = React.useState<AuditFilters>(conditions)
  const chips = appliedConditions(conditions)

  function choosePreset(id: (typeof AUDIT_PRESETS)[number]["id"]) {
    setCustomOpen(false)
    onApply({ kind: "preset", id }, conditions)
  }

  function applyCustom(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const found = checkCustomRange(sinceLocal, untilLocal)
    setProblems(found)
    if (found.length > 0) return
    onApply({ kind: "custom", sinceLocal, untilLocal }, conditions)
  }

  function problemOf(field: RangeProblem["field"]): string | null {
    return problems.find((problem) => problem.field === field)?.message ?? null
  }
  const sinceProblem = problemOf("since")
  const untilProblem = problemOf("until")

  function toggleEditor() {
    if (!editorOpen) setDraft(conditions)
    setEditorOpen(!editorOpen)
  }

  function search(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setEditorOpen(false)
    onApply(appliedWindow.range, { ...draft, since: "", until: "" })
  }

  function removeCondition(field: ConditionField) {
    setDraft((previous) => ({ ...previous, [field]: "" }))
    onApply(appliedWindow.range, { ...conditions, [field]: "" })
  }

  function reset() {
    setCustomOpen(false)
    setSinceLocal("")
    setUntilLocal("")
    setProblems([])
    setEditorOpen(false)
    setDraft(EMPTY_AUDIT_FILTERS)
    onApply({ kind: "preset", id: AUDIT_DEFAULT_PRESET }, EMPTY_AUDIT_FILTERS)
  }

  return (
    <div className="flex flex-col gap-3">
      <div
        role="group"
        aria-label="기간"
        className="flex flex-wrap items-center gap-2"
      >
        {AUDIT_PRESETS.map((preset) => {
          const pressed =
            !customOpen &&
            appliedWindow.range.kind === "preset" &&
            appliedWindow.range.id === preset.id
          return (
            <Button
              key={preset.id}
              size="sm"
              variant={pressed ? "default" : "outline"}
              aria-pressed={pressed}
              onClick={() => choosePreset(preset.id)}
            >
              {preset.label}
            </Button>
          )
        })}
        <Button
          size="sm"
          variant={customOpen ? "default" : "outline"}
          aria-pressed={customOpen}
          onClick={() => setCustomOpen(true)}
        >
          직접 지정
        </Button>
      </div>
      {customOpen && (
        <form
          onSubmit={applyCustom}
          aria-label="직접 지정 기간"
          className="flex flex-wrap items-end gap-3"
        >
          <Field className="w-auto">
            <FieldLabel htmlFor="audit-since">
              since (이후, {DISPLAY_TIME_ZONE_LABEL})
            </FieldLabel>
            <Input
              id="audit-since"
              type="datetime-local"
              value={sinceLocal}
              aria-invalid={sinceProblem !== null || undefined}
              aria-describedby={sinceProblem ? "audit-since-error" : undefined}
              onChange={(event) => setSinceLocal(event.target.value)}
            />
            <FieldError id="audit-since-error">{sinceProblem}</FieldError>
          </Field>
          <Field className="w-auto">
            <FieldLabel htmlFor="audit-until">
              until (이전, {DISPLAY_TIME_ZONE_LABEL})
            </FieldLabel>
            <Input
              id="audit-until"
              type="datetime-local"
              value={untilLocal}
              aria-invalid={untilProblem !== null || undefined}
              aria-describedby={untilProblem ? "audit-until-error" : undefined}
              onChange={(event) => setUntilLocal(event.target.value)}
            />
            <FieldError id="audit-until-error">{untilProblem}</FieldError>
          </Field>
          <Button type="submit" size="sm">
            기간 적용
          </Button>
        </form>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          aria-expanded={editorOpen}
          aria-controls="audit-filter-editor"
          onClick={toggleEditor}
        >
          <PlusIcon data-icon="inline-start" />
          필터 추가
        </Button>
        {chips.map((chip) => (
          <span
            key={chip.field}
            data-testid="audit-chip"
            data-field={chip.field}
            className="inline-flex h-7 max-w-full items-center gap-1 border border-border bg-muted pr-0.5 pl-2 text-sm"
          >
            <span className="truncate">
              {chip.field} = <span className="font-mono">{chip.value}</span>
            </span>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={`${chip.field} 조건 지우기`}
              onClick={() => removeCondition(chip.field)}
            >
              <XIcon aria-hidden="true" />
            </Button>
          </span>
        ))}
        <Button size="sm" variant="ghost" onClick={reset}>
          초기화
        </Button>
      </div>
      {editorOpen && (
        <form
          id="audit-filter-editor"
          onSubmit={search}
          aria-label="필터 추가"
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
                    onChange={(event) =>
                      setDraft((previous) => ({
                        ...previous,
                        [field.name]: event.target.value,
                      }))
                    }
                  />
                </Field>
              ))}
              {(Object.keys(CHOICES) as ChoiceField[]).map((field) => (
                <ChoiceSelect
                  key={field}
                  field={field}
                  value={draft[field]}
                  onChange={(value) =>
                    setDraft((previous) => ({ ...previous, [field]: value }))
                  }
                />
              ))}
            </div>
          </FieldGroup>
          <div className="flex justify-end">
            <Button type="submit">
              <SearchIcon data-icon="inline-start" />
              검색
            </Button>
          </div>
        </form>
      )}
    </div>
  )
}
