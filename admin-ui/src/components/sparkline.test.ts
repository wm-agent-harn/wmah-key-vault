import { describe, expect, it } from "vitest"

import {
  SPARKLINE_HEIGHT,
  SPARKLINE_WIDTH,
  sparklineLabel,
  sparklinePoints,
} from "@/components/sparkline"
import { presetOf } from "@/lib/audit-range"
import { LEDGER_SERIES_PRESET } from "@/lib/constants"

describe("sparklinePoints", () => {
  it("spreads the values across the width, the maximum at the top and zero at the bottom", () => {
    const points = sparklinePoints([0, 2, 4])
    expect(points.map(([x]) => x)).toEqual([
      0,
      SPARKLINE_WIDTH / 2,
      SPARKLINE_WIDTH,
    ])
    const [bottom, middle, top] = points.map(([, y]) => y)
    expect(bottom).toBe(SPARKLINE_HEIGHT - 1)
    expect(top).toBe(1)
    expect(middle).toBe((bottom + top) / 2)
  })

  it("lies flat on the bottom with nothing to show", () => {
    expect(sparklinePoints([0, 0]).map(([, y]) => y)).toEqual([
      SPARKLINE_HEIGHT - 1,
      SPARKLINE_HEIGHT - 1,
    ])
    expect(sparklinePoints([3])).toEqual([[SPARKLINE_WIDTH / 2, 1]])
  })
})

describe("sparklineLabel", () => {
  it("says the total, the largest bar and the step in hours", () => {
    const preset = presetOf(LEDGER_SERIES_PRESET)
    expect(sparklineLabel([1, 0, 3], preset.label, preset.stepSeconds)).toBe(
      `${preset.label} 추이 합계 4건, 최대 3건, ${preset.stepSeconds / 3600}시간 단위`
    )
    expect(sparklineLabel([1, 0, 3], "7일", 21600)).toBe(
      "7일 추이 합계 4건, 최대 3건, 6시간 단위"
    )
    expect(sparklineLabel([], "7일", 3600)).toBe(
      "7일 추이 합계 0건, 최대 0건, 1시간 단위"
    )
  })
})
