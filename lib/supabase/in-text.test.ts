import { describe, expect, it } from "vitest"
import { inText } from "./in-text"

describe("inText", () => {
  it("quotes every value and escapes quotes and backslashes", () => {
    expect(inText(["a", 'b"c', "d\\e", "f, (g)"])).toBe('("a","b\\"c","d\\\\e","f, (g)")')
  })
  it("drops repeats", () => expect(inText(["a", "a"])).toBe('("a")'))
})
