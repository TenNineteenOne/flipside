/** How long a Feed build's background part may run (#352). What it does to the queue is in lib/feed-queue/*.check.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const events: string[] = []
/** What the faked engine's background part does when it is told to stop. */
const engine = vi.hoisted(() => ({
  finish: null as null | ((signal?: AbortSignal) => Promise<void>),
  /** Fake time the blocking part (tier 1, soften runs) takes inside buildFeed. */
  blockingMs: 0,
  /** Like blockingMs, but waited for on the fake timers, so a deadline can pass meanwhile. */
  blockingWaitMs: 0,
  inputs: [] as unknown[],
  count: 5,
  requeued: 0,
  sourceDown: false,
  /** Whether the queue holds cards. */
  live: true,
  /** Whether unrated cards wait in it. */
  waiting: true,
  /** What "replace if full" answers. */
  full: true,
}))

vi.mock("@/lib/recommendation/engine", () => ({
  buildRecommendations: async (input: unknown) => (engine.inputs.push(input), vi.advanceTimersByTime(engine.blockingMs), engine.blockingWaitMs && await new Promise((r) => setTimeout(r, engine.blockingWaitMs)), { count: engine.count, requeued: engine.requeued, sourceDown: engine.sourceDown, pending: true, metrics: {}, finish: (signal?: AbortSignal) => engine.finish!(signal) }),
}))
vi.mock("@/lib/feed-queue", () => ({
  FeedQueue: class {
    async queueState() { return { live: engine.live, waiting: engine.waiting } }
    async replacing(mode: string, _since: number, wrote: boolean) {
      if (mode === "replace now") return { replaced: wrote, settle: async () => (events.push("settle"), false) }
      return { replaced: false, settle: async () => (events.push("replaceIfFull"), engine.full) }
    }
    async paint(coloursFor: (rows: unknown[]) => Promise<unknown>) { events.push("paint"); await coloursFor([]); return null }
  },
}))
/** The deadline each colour fill was given. */
const colourDeadlines: number[] = []
vi.mock("@/lib/feed/artist-pictures", () => ({ fillArtistColours: async (_s: unknown, _r: unknown, _p: unknown, deadline: number) => (colourDeadlines.push(deadline), new Map()), fillArtistPictures: async () => new Map() }))

/** What `after()` was handed; `outside`: it throws, as Next's does outside a request scope. */
const afterCalls = vi.hoisted(() => ({ tasks: [] as Array<() => unknown>, outside: false }))
vi.mock("next/server", () => ({
  after: (task: () => unknown) => {
    if (afterCalls.outside) throw new Error("`after` was called outside a request scope")
    afterCalls.tasks.push(task)
  },
}))

import { buildFeed, regenerateFeed } from "./refresh-feed"

const user = { id: "u1", fame_level: 2 }
const db = {} as never

beforeEach(() => {
  events.length = 0
  engine.blockingMs = 0
  engine.blockingWaitMs = 0
  colourDeadlines.length = 0
  afterCalls.tasks.length = 0
  afterCalls.outside = false
  engine.full = true
  engine.live = true
  engine.waiting = true
  engine.inputs.length = 0
  engine.count = 5
  engine.requeued = 0
  engine.sourceDown = false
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

describe("buildFeed: a Regenerate sets the old queue aside only once it wrote or re-queued cards", () => {
  it("an empty build leaves it; one that wrote, or only re-queued, replaces it", async () => {
    engine.finish = async () => {}
    engine.count = 0
    expect((await buildFeed(db, user, "replace now")).replaced).toBe(false)
    engine.requeued = 2
    expect((await buildFeed(db, user, "replace now")).replaced).toBe(true)
    engine.requeued = 0
    engine.count = 3
    expect((await buildFeed(db, user, "replace now")).replaced).toBe(true)
  })

  it("one whose blocking part returns past settleBy appends: no set-aside a kill at maxDuration could strand", async () => {
    engine.finish = async () => {}
    engine.blockingMs = 2_000
    expect((await buildFeed(db, user, "replace now", Date.now() + 5_000)).replaced).toBe(true)
    const late = await buildFeed(db, user, "replace now", Date.now() + 1_000)
    expect(late.replaced).toBe(false)
    await late.finish()
    expect(events).not.toContain("settle") // appended (the fake's non-"replace now" settle): nothing was set aside
  })
})

describe("FeedBuild.finish with a budget", () => {
  it("stops the background part at the budget and settles only after it has stopped", async () => {
    slowBackground()
    const build = await buildFeed(db, user, "replace now")
    const done = build.finish(Date.now() + 60_000)
    await vi.advanceTimersByTimeAsync(80_000)
    await done
    // Two writes before 50 s; the one at 60 s sees the abort. Settle comes after "stopped", never between writes.
    expect(events).toEqual(["write", "write", "stopped", "settle"])
  })

  it("does not wait forever for a background part that ignores the abort", async () => {
    engine.finish = () => new Promise<void>(() => {})
    const build = await buildFeed(db, user, "replace now")
    const done = build.finish(Date.now() + 60_000).then(() => "done")
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await done).toBe("done")
    expect(events).toEqual(["settle"]) // stopped by the deadline: no time left for colours
  })

  it("lets a background part that ends inside the budget finish untouched", async () => {
    let sawAbort = false
    engine.finish = async (signal) => { await new Promise((r) => setTimeout(r, 1_000)); sawAbort = !!signal?.aborted }
    const build = await buildFeed(db, user, "replace now")
    const done = build.finish(Date.now() + 60_000)
    await vi.advanceTimersByTimeAsync(60_000)
    await done
    expect(sawAbort).toBe(false)
    expect(events).toEqual(["settle", "paint"])
  })
})

describe("FeedBuild.finish with a deadline", () => {
  it("counts the blocking part against the deadline: a build that spent 80 s in buildFeed is still stopped by the deadline", async () => {
    engine.finish = () => new Promise<void>(() => {}) // ignores the abort: the worst case
    const t0 = Date.now()
    const by = t0 + 270_000
    engine.blockingMs = 80_000
    const build = await buildFeed(db, user, "replace now")
    let endedAt = 0
    const done = build.finish(by).then(() => void (endedAt = Date.now()))
    await vi.advanceTimersByTimeAsync(300_000)
    await done
    expect(endedAt).toBeLessThanOrEqual(by) // abort at by - 10 s, grace up to by: settle and colours start by the deadline
    expect(endedAt).toBeGreaterThanOrEqual(by - 10_000)
  })

  it("gives the colour pass the same deadline: no batch of colours starts after it", async () => {
    engine.finish = async () => {}
    const by = Date.now() + 60_000
    const build = await buildFeed(db, user, "replace now")
    await build.finish(by)
    expect(colourDeadlines).toEqual([by])
  })

  it("a background part cut at the deadline leaves no time for colours: the pass is skipped (the nightly job paints)", async () => {
    slowBackground()
    const build = await buildFeed(db, user, "replace now")
    const done = build.finish(Date.now() + 60_000)
    await vi.advanceTimersByTimeAsync(80_000)
    await done
    expect(events).toEqual(["write", "write", "stopped", "settle"])
  })
})

describe("regenerateFeed (the weekly Feed job)", () => {
  it("gives the build the budget it was given, and still replaces a full Feed after the cut", async () => {
    slowBackground()
    const result = regenerateFeed(db, "u1", 2, Date.now() + 60_000)
    await vi.advanceTimersByTimeAsync(80_000)
    expect(await result).toBe("fresh")
    expect(events.indexOf("stopped")).toBeLessThan(events.indexOf("replaceIfFull"))
  })

  it("a build cut by its deadline that left the Feed thin is down (its claim is released for a later run), not thin (#349)", async () => {
    slowBackground()
    engine.full = false
    const result = regenerateFeed(db, "u1", 2, Date.now() + 60_000)
    await vi.advanceTimersByTimeAsync(80_000)
    expect(await result).toBe("down")
  })

  it("a blocking part that runs past the deadline is given up on by the deadline: down (its claim is released), and the late build is stopped when it returns (outside a request: at once)", async () => {
    afterCalls.outside = true
    let signal: AbortSignal | undefined
    engine.finish = async (s) => void (signal = s)
    engine.blockingWaitMs = 200_000
    const by = Date.now() + 100_000
    let endedAt = 0
    const result = regenerateFeed(db, "u1", 2, by).then((r) => ((endedAt = Date.now()), r))
    await vi.advanceTimersByTimeAsync(100_000)
    expect(await result).toBe("down")
    expect(endedAt).toBeLessThanOrEqual(by)
    await vi.advanceTimersByTimeAsync(100_000)
    // Its background tiers are aborted before they start, its confirms flushed; it neither replaces nor paints.
    expect(signal?.aborted).toBe(true)
    expect(events).toEqual([])
  })

  it("in a request, the late build's stop runs inside after(), so the invocation waits for it", async () => {
    let signal: AbortSignal | undefined
    engine.finish = async (s) => void (signal = s)
    engine.blockingWaitMs = 200_000
    const result = regenerateFeed(db, "u1", 2, Date.now() + 100_000)
    await vi.advanceTimersByTimeAsync(100_000)
    expect(await result).toBe("down")
    expect(afterCalls.tasks).toHaveLength(1)
    const task = afterCalls.tasks[0]()
    await vi.advanceTimersByTimeAsync(100_000)
    await task
    expect(signal?.aborted).toBe(true) // the task the invocation waits on is the stop itself
  })

  it("a build that ended inside its deadline and left the Feed thin is thin", async () => {
    engine.finish = async () => {}
    engine.full = false
    const result = regenerateFeed(db, "u1", 2, Date.now() + 60_000)
    await vi.advanceTimersByTimeAsync(80_000)
    expect(await result).toBe("thin")
  })
})

describe("buildFeed and outages (#349)", () => {
  it("a replacing build over a queue that has cards asks the engine to keep it; an append build, or an empty queue, does not", async () => {
    engine.finish = async () => {}
    await buildFeed(db, user, "replace now")
    await buildFeed(db, user, "replace if full")
    await buildFeed(db, user, "append")
    engine.live = false
    await buildFeed(db, user, "replace now")
    expect(engine.inputs.map((i) => (i as { keepQueue: boolean }).keepQueue)).toEqual([true, true, false, false])
    // Whether unrated cards wait is asked only for a replacing build, and passed as it is.
    engine.live = true
    engine.waiting = false
    engine.inputs.length = 0
    await buildFeed(db, user, "replace now")
    await buildFeed(db, user, "append")
    expect(engine.inputs.map((i) => (i as { cardsWaiting: boolean }).cardsWaiting)).toEqual([false, false])
    engine.waiting = true
    await buildFeed(db, user, "replace if full")
    expect((engine.inputs.at(-1) as { cardsWaiting: boolean }).cardsWaiting).toBe(true)
  })

  it("the weekly job: an outage that left nothing is down (its claim is released), not thin (#349)", async () => {
    engine.finish = async () => {}
    engine.full = false
    engine.count = 0
    engine.sourceDown = true
    expect(await regenerateFeed(db, "u1", 2)).toBe("down")
  })
})
