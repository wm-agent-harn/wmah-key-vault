import * as React from "react"

import { Button } from "@/components/ui/button"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  checkCustomRange,
  presetOf,
  type AuditRange,
  type RangeProblem,
} from "@/lib/audit-range"
import { DISPLAY_TIME_ZONE_LABEL, type AuditPresetId } from "@/lib/constants"

/**
 * The choice of a window — a preset, or 직접 지정 with its two fields — for a screen that
 * draws one (감사, 개요). The buttons and the fields are two components, as a screen may put
 * them apart; this holds what they share. Nothing is read here: a choice goes to `onApply`.
 */
export function usePeriod(
  applied: AuditRange,
  onApply: (range: AuditRange) => void
) {
  const custom = applied.kind === "custom" ? applied : null
  const [customOpen, setCustomOpen] = React.useState(custom !== null)
  const [sinceLocal, setSinceLocal] = React.useState(custom?.sinceLocal ?? "")
  const [untilLocal, setUntilLocal] = React.useState(custom?.untilLocal ?? "")
  // Why the last 기간 적용 was refused, per field; nothing was read.
  const [problems, setProblems] = React.useState<RangeProblem[]>([])
  return {
    applied,
    customOpen,
    openCustom: () => setCustomOpen(true),
    choosePreset(id: AuditPresetId) {
      setCustomOpen(false)
      onApply({ kind: "preset", id })
    },
    sinceLocal,
    setSinceLocal,
    untilLocal,
    setUntilLocal,
    problemOf: (field: RangeProblem["field"]): string | null =>
      problems.find((problem) => problem.field === field)?.message ?? null,
    applyCustom() {
      const found = checkCustomRange(sinceLocal, untilLocal)
      setProblems(found)
      if (found.length > 0) return
      onApply({ kind: "custom", sinceLocal, untilLocal })
    },
    /** Back to no 직접 지정 at all; what to read instead is the screen's. */
    clear() {
      setCustomOpen(false)
      setSinceLocal("")
      setUntilLocal("")
      setProblems([])
    },
  }
}

type Period = ReturnType<typeof usePeriod>

export function PeriodButtons({
  period,
  presets,
}: {
  period: Period
  presets: readonly AuditPresetId[]
}) {
  const { applied, customOpen } = period
  return (
    <div
      role="group"
      aria-label="기간"
      className="flex flex-wrap items-center gap-2"
    >
      {presets.map((id) => {
        const pressed =
          !customOpen && applied.kind === "preset" && applied.id === id
        return (
          <Button
            key={id}
            size="sm"
            variant={pressed ? "default" : "outline"}
            aria-pressed={pressed}
            onClick={() => period.choosePreset(id)}
          >
            {presetOf(id).label}
          </Button>
        )
      })}
      <Button
        size="sm"
        variant={customOpen ? "default" : "outline"}
        aria-pressed={customOpen}
        onClick={period.openCustom}
      >
        직접 지정
      </Button>
    </div>
  )
}

/** 직접 지정's fields, while it is chosen. */
export function CustomPeriodForm({ period }: { period: Period }) {
  if (!period.customOpen) return null
  const sinceProblem = period.problemOf("since")
  const untilProblem = period.problemOf("until")
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        period.applyCustom()
      }}
      aria-label="직접 지정 기간"
      // Lined up at the top: a refused field's message grows it downwards only, and the
      // other field and the button stay level with its input.
      className="flex flex-wrap items-start gap-3"
    >
      <Field className="w-auto">
        <FieldLabel htmlFor="period-since">
          since (이후, {DISPLAY_TIME_ZONE_LABEL})
        </FieldLabel>
        <Input
          id="period-since"
          type="datetime-local"
          value={period.sinceLocal}
          aria-invalid={sinceProblem !== null || undefined}
          aria-describedby={sinceProblem ? "period-since-error" : undefined}
          onChange={(event) => period.setSinceLocal(event.target.value)}
        />
        <FieldError
          id="period-since-error"
          // Wraps at the input's width: a long message would widen the field.
          className="[contain:inline-size]"
        >
          {sinceProblem}
        </FieldError>
      </Field>
      <Field className="w-auto">
        <FieldLabel htmlFor="period-until">
          until (이전, {DISPLAY_TIME_ZONE_LABEL})
        </FieldLabel>
        <Input
          id="period-until"
          type="datetime-local"
          value={period.untilLocal}
          aria-invalid={untilProblem !== null || undefined}
          aria-describedby={untilProblem ? "period-until-error" : undefined}
          onChange={(event) => period.setUntilLocal(event.target.value)}
        />
        <FieldError
          id="period-until-error"
          // Wraps at the input's width: a long message would widen the field.
          className="[contain:inline-size]"
        >
          {untilProblem}
        </FieldError>
      </Field>
      <Field role="none" className="w-auto">
        {/* The fields' label line, empty, and a button as tall as their inputs. */}
        <FieldLabel aria-hidden="true" className="invisible">
          &nbsp;
        </FieldLabel>
        <Button type="submit">기간 적용</Button>
      </Field>
    </form>
  )
}
