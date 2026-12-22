/** How long a Feed build's background part may run (#352). What it does to the queue is in lib/feed-queue/*.check.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const events: string[] = []
/** What the faked engine's background part does when it is told to stop. */
const engine = vi.hoisted(() => ({
  finish: null as null | ((signal?: AbortSignal) => Promise<void>),
}))

vi.mock("@/lib/recommendation/engine", () => ({
  buildRecommendations: async () => ({ count: 5, pending: true, metrics: {}, finish: (signal?: AbortSignal) => engine.finish!(signal) }),
}))
vi.mock("@/lib/feed-queue", () => ({
  FeedQueue: class {
    async replaceNow() { return { settle: async () => void events.push("settle") } }
    async replaceIfFull() { events.push("replaceIfFull"); return true }
    async paint() { events.push("paint"); return null }
  },
}))
vi.mock("@/lib/feed/artist-pictures", () => ({ fillArtistColours: async () => new Map(), fillArtistPictures: async () => new Map() }))

import { buildFeed, regenerateFeed } from "./refresh-feed"

const user = { id: "u1", fame_level: 2 }
const db = {} as never

beforeEach(() => {
  events.length = 0
  vi.useFakeTimers()
  vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => vi.useRealTimers())

/** A background part that writes a row every 20 s until it is told to stop, then writes nothing more. */
function slowBackground() {
  engine.finish = (signal) =>
    new Promise<void>((resolve) => {
      const tick = setInterval(() => {
        if (signal?.aborted) { clearInterval(tick); events.push("stopped"); resolve(); return }
        events.push("write")
      }, 20_000)
    })
}

describe("FeedBuild.finish with a budget", () => {
  it("stops the background part at the budget and settles only after it has stopped", async () => {
    slowBackground()
    const build = await buildFeed(db, user, "replace now")
    const done = build.finish(50_000)
    await vi.advanceTimersByTimeAsync(80_000)
    await done
    // Two writes before 50 s; the one at 60 s sees the abort. Settle and colours come after "stopped", never between writes.
    expect(events).toEqual(["write", "write", "stopped", "settle", "paint"])
  })

  it("does not wait forever for a background part that ignores the abort", async () => {
    engine.finish = () => new Promise<void>(() => {})
    const build = await buildFeed(db, user, "replace now")
    const done = build.finish(50_000).then(() => "done")
    await vi.advanceTimersByTimeAsync(50_000 + 10_000)
    expect(await done).toBe("done")
    expect(events).toEqual(["settle", "paint"])
  })

  it("lets a background part that ends inside the budget finish untouched", async () => {
    let sawAbort = false
    engine.finish = async (signal) => { await new Promise((r) => setTimeout(r, 1_000)); sawAbort = !!signal?.aborted }
    const build = await buildFeed(db, user, "replace now")
    const done = build.finish(50_000)
    await vi.advanceTimersByTimeAsync(60_000)
    await done
    expect(sawAbort).toBe(false)
    expect(events).toEqual(["settle", "paint"])
  })
})

describe("regenerateFeed (the weekly Feed job)", () => {
  it("gives the build the budget it was given, and still replaces a full Feed after the cut", async () => {
    slowBackground()
    const result = regenerateFeed(db, "u1", 2, 50_000)
    await vi.advanceTimersByTimeAsync(80_000)
    expect(await result).toBe("fresh")
    expect(events.indexOf("stopped")).toBeLessThan(events.indexOf("replaceIfFull"))
  })
})
