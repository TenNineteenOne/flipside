import { describe, it, expect } from "vitest"
import { formatGenTiming } from "./gen-timing"

describe("formatGenTiming", () => {
  it("renders a single-line structured log with rounded ms", () => {
    const line = formatGenTiming({
      userId: "u1",
      phases: { gather: 812.4, primary: 2940.9 },
      totalMs: 3810.2,
      misses: 24,
    })
    expect(line).toBe(
      "[gen-timing] user=u1 gather=812 primary=2941 total=3810 misses=24"
    )
  })

  it("omits absent phases and defaults counters to 0", () => {
    const line = formatGenTiming({ userId: "u2", phases: {}, totalMs: 100.6 })
    expect(line).toBe("[gen-timing] user=u2 total=101 misses=0")
  })

  it("appends itunesCalls when provided", () => {
    const line = formatGenTiming({
      userId: "u3",
      phases: { primary: 1200, preview: 400 },
      totalMs: 2000,
      misses: 5,
      itunesCalls: 18,
    })
    expect(line).toBe(
      "[gen-timing] user=u3 primary=1200 preview=400 total=2000 misses=5 itunesCalls=18"
    )
  })

  it("omits call fields cleanly when not provided", () => {
    const line = formatGenTiming({
      userId: "u4",
      phases: { primary: 500 },
      totalMs: 800,
    })
    expect(line).not.toContain("itunesCalls")
    expect(line).toBe("[gen-timing] user=u4 primary=500 total=800 misses=0")
  })

  it("renders zero call counts when explicitly set to 0", () => {
    const line = formatGenTiming({
      userId: "u5",
      phases: {},
      totalMs: 100,
      itunesCalls: 0,
    })
    expect(line).toBe("[gen-timing] user=u5 total=100 misses=0 itunesCalls=0")
  })

  it("appends per-endpoint Last.fm counts when provided", () => {
    const line = formatGenTiming({
      userId: "u6",
      phases: { primary: 1000 },
      totalMs: 1500,
      itunesCalls: 10,
      lastfmCalls: { similar: 8, getInfo: 12, tag: 3, search: 0, user: 0, total: 23 },
    })
    expect(line).toBe(
      "[gen-timing] user=u6 primary=1000 total=1500 misses=0 itunesCalls=10 lastfmCalls=23 lastfm(similar=8,getInfo=12,tag=3,search=0,user=0)"
    )
  })

  it("omits the lastfm tokens cleanly when lastfmCalls is not provided", () => {
    const line = formatGenTiming({ userId: "u7", phases: { primary: 500 }, totalMs: 800 })
    expect(line).not.toContain("lastfmCalls")
    expect(line).not.toContain("lastfm(")
  })
})
