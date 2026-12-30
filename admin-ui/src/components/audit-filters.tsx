import * as React from "react"
import { PlusIcon, SearchIcon, XIcon } from "lucide-react"

import {
  CustomPeriodForm,
  PeriodButtons,
  usePeriod,
} from "@/components/period-picker"
import { Button } from "@/components/ui/button"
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
import { Switch } from "@/components/ui/switch"
import { EMPTY_AUDIT_FILTERS, type AuditFilters } from "@/lib/api"
import {
  appliedConditions,
  type AuditRange,
  type AuditWindow,
  type ConditionField,
} from "@/lib/audit-range"
import { AUDIT_DEFAULT_PRESET, AUDIT_PRESETS } from "@/lib/constants"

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
  action: "action",
  operation: "operation",
  result: "result",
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
 * The window (presets or 직접 지정) and the conditions (chips, edited through "필터 추가";
 * 자동 읽기 숨김, a switch applied as it is turned, as a period button is). Nothing here
 * searches by itself: every change goes through `onApply`, which resolves the window at
 * that moment.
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
  const period = usePeriod(appliedWindow.range, (range) =>
    onApply(range, conditions)
  )
  const [editorOpen, setEditorOpen] = React.useState(false)
  const [draft, setDraft] = React.useState<AuditFilters>(conditions)
  const chips = appliedConditions(conditions)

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

  function hideRunnerReads(checked: boolean) {
    setDraft((previous) => ({ ...previous, hideRunnerReads: checked }))
    onApply(appliedWindow.range, { ...conditions, hideRunnerReads: checked })
  }

  function reset() {
    period.clear()
    setEditorOpen(false)
    setDraft(EMPTY_AUDIT_FILTERS)
    onApply({ kind: "preset", id: AUDIT_DEFAULT_PRESET }, EMPTY_AUDIT_FILTERS)
  }

  return (
    <div className="flex flex-col gap-3">
      <PeriodButtons
        period={period}
        presets={AUDIT_PRESETS.map((preset) => preset.id)}
      />
      <CustomPeriodForm period={period} />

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
        <div className="flex items-center gap-2">
          <Switch
            id="audit-hide-runner-reads"
            checked={conditions.hideRunnerReads}
            onCheckedChange={hideRunnerReads}
          />
          <FieldLabel htmlFor="audit-hide-runner-reads">
            자동 읽기 숨김
          </FieldLabel>
        </div>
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
