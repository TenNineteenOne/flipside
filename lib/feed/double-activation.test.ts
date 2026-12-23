import { describe, it, expect } from "vitest"
import { isRepeatActivation } from "./double-activation"

describe("isRepeatActivation", () => {
  const last = { key: "thumbs_up:a", at: 1000 }
  it("ignores the same control on the same artist within 350ms (a double tap would un-like)", () => {
    expect(isRepeatActivation(last, "thumbs_up:a", 1349)).toBe(true)
  })
  it("lets a deliberate second tap through from 350ms on (un-like stays)", () => {
    expect(isRepeatActivation(last, "thumbs_up:a", 1350)).toBe(false)
  })
  it("never blocks another control, another artist or the first tap", () => {
    expect(isRepeatActivation(last, "save:a", 1010)).toBe(false)
    expect(isRepeatActivation(last, "thumbs_up:b", 1010)).toBe(false)
    expect(isRepeatActivation(null, "thumbs_up:a", 1010)).toBe(false)
  })
})
