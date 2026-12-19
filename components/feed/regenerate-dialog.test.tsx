import { describe, expect, it } from "vitest"
import { renderToString } from "react-dom/server"
import { localDay, RegenerateDialog, regenPlan } from "./regenerate-dialog"

describe("regenerate confirm", () => {
  it("asks only when unrated cards would be lost and today isn't opted out", () => {
    const plan = (n: number, stored: string | null) => regenPlan(n, stored, "2026-11-12", "none")
    expect(plan(5, null)).toBe("ask")
    expect(plan(5, "2026-11-11")).toBe("ask") // yesterday's opt-out expired
    expect(plan(5, "2026-11-12")).toBe("only")
    expect(plan(5, "2026-11-12:both")).toBe("only") // remembered from before the playlist was gone
    expect(plan(0, null)).toBe("only")
  })

  it("with a playlist, always asks unless today's choice is remembered", () => {
    const plan = (stored: string | null, playlist: "ready" | "limit" = "ready") => regenPlan(0, stored, "2026-11-12", playlist)
    expect(plan(null)).toBe("ask")
    expect(plan("2026-11-12")).toBe("ask") // ticked before there was a playlist
    expect(plan("2026-11-11:both")).toBe("ask")
    expect(plan("2026-11-12:both")).toBe("both")
    expect(plan("2026-11-12:only")).toBe("only")
    expect(plan("2026-11-12:both", "limit")).toBe("ask")
    expect(plan("2026-11-12:only", "limit")).toBe("only")
  })

  it("offers the playlist update, and at the limit says why it can't", () => {
    const html = (playlist: "ready" | "limit") => renderToString(<RegenerateDialog open={false} remaining={12} playlist={playlist} onCancel={() => {}} onConfirm={() => {}} />).replaceAll("<!-- -->", "")
    expect(html("ready")).toMatch(/Regenerate and update playlist.*Regenerate only.*Cancel/)
    expect(html("ready")).toContain("Remember my choice for today")
    expect(html("limit")).not.toContain("Regenerate and update playlist")
    expect(html("limit")).toContain("had its 5 updates for today")
  })

  it("localDay is the viewer's local date, zero-padded", () => {
    expect(localDay(new Date(2026, 0, 3, 23, 59))).toBe("2026-01-03")
  })

  it("renders the question, the count, the opt-out and both buttons", () => {
    const html = renderToString(<RegenerateDialog open={false} remaining={12} onCancel={() => {}} onConfirm={() => {}} />).replaceAll("<!-- -->", "")
    expect(html).toContain("Regenerate your feed?")
    expect(html).toContain("Your 12 unrated artists will be replaced.")
    expect(html).toMatch(/<input type="checkbox"\/>Don’t ask again today/)
    expect(html).toContain(">Cancel</button>")
    expect(html).toContain(">Yes, regenerate</button>")
  })
})
