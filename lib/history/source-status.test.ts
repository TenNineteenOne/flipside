import { describe, expect, it } from "vitest"
import { sourceErrorText, type SourceErrorCode } from "./source-status"

describe("sourceErrorText", () => {
  it.each(["not_found", "private", "empty", "unavailable", "storage"] as const)("%s has its own text naming the source", (code) => {
    expect(sourceErrorText(code, "stats.fm")).toContain("stats.fm")
  })

  it("a code this build does not know still reads as a sentence, never undefined (#352)", () => {
    const text = sourceErrorText("from_the_future" as SourceErrorCode, "Last.fm")
    expect(text).toBe("We couldn't sync your Last.fm history. Try again in a few minutes.")
  })
})
