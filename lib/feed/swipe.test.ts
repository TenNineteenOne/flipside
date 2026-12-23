import { describe, it, expect } from "vitest"
import fs from "node:fs"
import path from "node:path"
import { release, swipeDirection, velocity } from "./swipe"

describe("swipeDirection", () => {
  it("commits past 96px either way, whatever the speed", () => {
    expect(swipeDirection(97, 0)).toBe(1)
    expect(swipeDirection(-97, 0)).toBe(-1)
  })
  it("springs back at or under the threshold when slow", () => {
    expect(swipeDirection(96, 0)).toBe(0)
    expect(swipeDirection(-60, -100)).toBe(0)
    expect(swipeDirection(0, 0)).toBe(0)
  })
  it("a fast flick past 40px commits", () => {
    expect(swipeDirection(41, 501)).toBe(1)
    expect(swipeDirection(-41, -501)).toBe(-1)
  })
  it("a fast flick under 40px, or against the drag direction, does not", () => {
    expect(swipeDirection(40, 900)).toBe(0)
    expect(swipeDirection(60, -900)).toBe(0)
    expect(swipeDirection(-60, 900)).toBe(0)
  })
  it("past the threshold, a fast flick back the other way cancels", () => {
    expect(swipeDirection(150, -501)).toBe(0)
    expect(swipeDirection(-150, 501)).toBe(0)
  })
  it("past the threshold, a slow movement back still commits", () => {
    expect(swipeDirection(150, -500)).toBe(1)
    expect(swipeDirection(-150, 500)).toBe(-1)
  })
})

describe("velocity", () => {
  const at = (...p: [number, number][]) => p.map(([x, t]) => ({ x, t }))
  it("is px/s from the newest point more than 100ms older than the last", () => {
    expect(velocity(at([0, 0], [10, 50], [50, 150], [100, 200]))).toBe(600)
    expect(velocity(at([0, 0], [60, 100], [100, 200]))).toBe(500)   // exactly 100ms older is still too new
  })
  it("uses the pointer-down point when the whole drag is under 100ms", () => {
    expect(velocity(at([0, 0], [100, 40], [160, 80]))).toBe(2000)
  })
  it("skips a pointer-down held long before a flick", () => {
    expect(velocity(at([0, 0], [10, 500], [100, 550]))).toBe(1800)
  })
  it("is 0 with one point or no time", () => {
    expect(velocity(at([0, 0]))).toBe(0)
    expect(velocity(at([0, 5], [40, 5]))).toBe(0)
  })
})

describe("release", () => {
  const at = (...p: [number, number][]) => p.map(([x, t]) => ({ x, t }))
  it("a fast drag held still before letting go springs back: the release point counts", () => {
    expect(release(at([0, 0], [30, 5], [60, 10]), { x: 60, t: 1010 })).toBe(0)
  })
  it("a flick released at once commits; a long drag commits whatever the speed", () => {
    expect(release(at([0, 0], [30, 5], [60, 10]), { x: 62, t: 12 })).toBe(1)
    expect(release(at([0, 0], [-120, 400]), { x: -120, t: 2000 })).toBe(-1)
  })
})

describe("feed.css's swipe rules", () => {
  it("read --ev-x with a 0 fallback: without @property (Safari < 16.4, Firefox < 128) it is unset at rest, and the overlays' opacity would fall back to 1", () => {
    const css = fs.readFileSync(path.join(__dirname, "../../components/feed/feed.css"), "utf8")
    expect(css.match(/var\(--ev-x[^)]*\)/g)?.filter((v) => v !== "var(--ev-x, 0)")).toEqual([])
  })
})
