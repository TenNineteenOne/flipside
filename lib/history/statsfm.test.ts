/** The stats.fm history adapter, through its interface with a fake fetch: no network. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetCalls, snapshotCalls } from "@/lib/metrics/api-call-counter"
import { createOutbound } from "@/lib/outbound-call"
import { fetchStatsFmPlays, STATSFM_GATE } from "./statsfm"

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const item = (name: string, streams: number) => ({ streams, artist: { name, genres: ["jazz"] } })

/** Answers each window from `lists`; records every URL. */
function fakeFetch(lists: Record<string, unknown[]>) {
  const urls: string[] = []
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    urls.push(url)
    const window = Object.keys(lists).find((w) => url.includes(w))
    return window ? json({ items: lists[window] }) : json({}, 500)
  }) as unknown as typeof fetch
  return { fn, urls }
}

const lists = { "range=lifetime": [item("Fav", 400)], "after=": [item("Fav", 20)], "range=months": [item("New", 15)] }

beforeEach(() => resetCalls())
afterEach(() => vi.unstubAllGlobals())

describe("fetchStatsFmPlays", () => {
  it("counts every request as a stats.fm call through its own gate", async () => {
    const { fn, urls } = fakeFetch(lists)
    vi.stubGlobal("fetch", fn)
    expect(await fetchStatsFmPlays("me")).toEqual([
      { name: "Fav", genres: ["jazz"], plays: 400, year: 20 },
      { name: "New", genres: ["jazz"], recent: 15, plays: 15 },
    ])
    expect(urls).toHaveLength(3)
    expect(snapshotCalls().statsfm).toBe(3)
  })

  it("an injected fetch and gate carry every request, retries included", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("the global fetch was used") }))
    const { fn, urls } = fakeFetch({ "range=lifetime": lists["range=lifetime"], "range=months": lists["range=months"] })
    let gated = 0
    const limiter = { run: <T,>(f: () => Promise<T>) => { gated++; return f() } }
    // The past-year window fails twice (asked again once); six months alone is enough.
    expect(await fetchStatsFmPlays("me", { fetch: fn, limiter })).toEqual([
      { name: "Fav", genres: ["jazz"], plays: 400 },
      { name: "New", genres: ["jazz"], recent: 15, plays: 15 },
    ])
    expect(urls).toHaveLength(4)
    expect(gated).toBe(4)
  })
})

describe("the stats.fm gate", () => {
  it("lets three cold pulls at once through without a wait (18 in flight, 75 calls); call 81 waits", async () => {
    let clock = 0
    const sleep = vi.fn(async (ms: number) => { clock += ms })
    const gate = createOutbound({ ...STATSFM_GATE, now: () => clock, sleep })
    let inFlight = 0
    let release!: () => void
    const held = new Promise<void>((r) => { release = r })
    const calls = Array.from({ length: 75 }, () => gate.run(async () => { inFlight++; await held }))
    await new Promise((r) => setTimeout(r, 0))
    expect(inFlight).toBe(18)
    release()
    await Promise.all(calls)
    expect(sleep).not.toHaveBeenCalled()
    for (let i = 0; i < 5; i++) await gate.run(async () => {})
    expect(sleep).not.toHaveBeenCalled()
    await gate.run(async () => {}) // the 81st: the burst is spent
    expect(sleep).toHaveBeenCalled()
  })

  it("time queued in the gate counts against a pull's read: four pulls on a spent burst answer within 6 s, with fewer pages", async () => {
    vi.useFakeTimers()
    try {
      const gate = createOutbound(STATSFM_GATE)
      await Promise.all(Array.from({ length: 80 }, () => gate.run(async () => {}))) // earlier pulls spent the burst
      // Every lifetime page is full and well played: a pull wants all 21.
      const full = Array.from({ length: 500 }, (_, i) => item(`A${i}`, 1000))
      const pulls = Array.from({ length: 4 }, () => {
        const { fn, urls } = fakeFetch({ "range=lifetime": full, "after=": [item("A0", 20)], "range=months": [] })
        let doneAt = Infinity
        const read = fetchStatsFmPlays("me", { fetch: fn, limiter: gate }).then(() => (doneAt = Date.now()))
        return { urls, read, done: () => doneAt }
      })
      const start = Date.now()
      await vi.advanceTimersByTimeAsync(6_000)
      for (const p of pulls) expect(p.done() - start).toBeLessThanOrEqual(6_000)
      expect(pulls.every((p) => p.urls.length >= 3 && p.urls.length < 23)).toBe(true)
      await Promise.all(pulls.map((p) => p.read))
    } finally {
      await vi.runAllTimersAsync()
      vi.useRealTimers()
    }
  })

  it("a slow answer is not cut short: page 0, the windows and a sent later page at 7 s each still land", async () => {
    vi.useFakeTimers()
    try {
      const full = Array.from({ length: 500 }, (_, i) => item(`A${i}`, 1000))
      const run = async (slow: (url: string) => boolean) => {
        const urls: string[] = []
        const f = (async (input: RequestInfo | URL) => {
          const url = String(input)
          urls.push(url)
          if (slow(url)) await new Promise((r) => setTimeout(r, 7_000))
          return json({ items: url.includes("range=lifetime") ? full : [item("A0", 20)] })
        }) as unknown as typeof fetch
        const read = fetchStatsFmPlays("me", { fetch: f, limiter: createOutbound(STATSFM_GATE) })
        await vi.advanceTimersByTimeAsync(20_000)
        const plays = await read
        return { plays, lifetime: urls.filter((u) => u.includes("range=lifetime")).length, all: urls.length }
      }
      // Everything at 7 s: page 0 lands (past 4 s, so no later batch), and each window on its first try.
      expect(await run(() => true)).toMatchObject({ lifetime: 1, all: 3, plays: expect.arrayContaining([expect.objectContaining({ name: "A0", year: 20 })]) })
      // Page 0 at once, the later pages at 7 s: the batch sent before 4 s lands.
      expect(await run((u) => !u.includes("offset=0&"))).toMatchObject({ lifetime: 5 })
    } finally {
      await vi.runAllTimersAsync()
      vi.useRealTimers()
    }
  })
})
