/** The stats.fm history adapter, through its interface with a fake fetch: no network. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetCalls, snapshotCalls } from "@/lib/metrics/api-call-counter"
import { fetchStatsFmPlays } from "./statsfm"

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
