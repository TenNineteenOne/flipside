import { describe, it, expect } from "vitest"
import {
  CHALLENGE_TEMPLATES,
  getISOWeekStart,
  pickWeeklyTemplate,
} from "./engine"

const weekOf = (i: number) => getISOWeekStart(new Date(Date.UTC(2026, 0, 5 + 7 * i)))

describe("pickWeeklyTemplate (#175 rotation)", () => {
  it("is stable within a week, never repeats consecutively, and cycles the whole rotating set", () => {
    const week = weekOf(0)
    expect(pickWeeklyTemplate(week)).toBe(pickWeeklyTemplate(week))
    const picks = Array.from({ length: 30 }, (_, i) => pickWeeklyTemplate(weekOf(i)).key)
    picks.slice(1).forEach((k, i) => expect(k).not.toBe(picks[i]))
    const keys = new Set(picks)
    expect(keys.size).toBeGreaterThanOrEqual(10)
    for (const k of keys) {
      // credited by the RPC's prefix match
      expect(/^(thumbs_up|save)_/.test(k)).toBe(true)
    }
    expect(keys.has("thumbs_up_any") && keys.has("thumbs_up_deep")).toBe(true)
    expect([...keys].some((k) => k.startsWith("save_"))).toBe(true)
  })

  it("template keys are unique", () => {
    const all = CHALLENGE_TEMPLATES.map((t) => t.key)
    expect(new Set(all).size).toBe(all.length)
  })
})
