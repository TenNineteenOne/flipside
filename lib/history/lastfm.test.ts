/** The Last.fm history adapter, through its interface with a fake fetch and gate: no network. */
import { beforeEach, describe, expect, it } from "vitest"
import { resetCalls, snapshotCalls } from "@/lib/metrics/api-call-counter"
import { fetchLastfmPlays } from "./lastfm"

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

/** Fake fetch answering from a queue; records every URL. */
function fakeFetch(...responses: Response[]) {
  const calls: Array<{ url: string }> = []
  const fn = (async (input: RequestInfo | URL) => {
    calls.push({ url: String(input) })
    const next = responses.shift()
    if (!next) throw new Error("fakeFetch: no response queued")
    return next
  }) as typeof fetch
  return { fn, calls }
}

const plays = (fn: typeof fetch) => fetchLastfmPlays("u", { apiKey: () => "k", fetch: fn })

beforeEach(() => resetCalls())

describe("key and gate", () => {
  it("throws without a key, before any request", async () => {
    const { fn, calls } = fakeFetch()
    await expect(fetchLastfmPlays("u", { apiKey: () => undefined, fetch: fn })).rejects.toThrow("Last.fm API key is not configured")
    expect(calls).toHaveLength(0)
  })

  it("routes every request through the gate and counts it as a user call", async () => {
    let gated = 0
    const limiter = { run: <T,>(f: () => Promise<T>) => { gated++; return f() } }
    const { fn } = fakeFetch(
      json({ topartists: { artist: [{ name: "U1" }] } }),
      json({ recenttracks: { track: { artist: { "#text": "U2" } } } }),
      json({}),
      json({}),
    )
    expect(await fetchLastfmPlays("me", { apiKey: () => "k", fetch: fn, limiter })).toEqual([{ name: "U1", plays: 1 }, { name: "U2", plays: 1 }])
    expect(gated).toBe(4)
    expect(snapshotCalls().lastfm).toMatchObject({ user: 4, total: 4 })
  })
})

describe("fetchLastfmPlays", () => {
  it("throws on a non-2xx or a Last.fm error body", async () => {
    const a = fakeFetch(json({}, 500), json({})).fn
    await expect(plays(a)).rejects.toThrow("HTTP 500")
    const b = fakeFetch(json({ error: 6, message: "User not found" }), json({})).fn
    await expect(plays(b)).rejects.toThrow("User not found")
  })

  it("accepts a single top artist as an object, and trims names", async () => {
    const { fn } = fakeFetch(
      json({ topartists: { artist: { name: "Radiohead " } } }),
      json({ recenttracks: { track: [{ artist: { "#text": "Radiohead" } }, { artist: { "#text": "  " } }] } }),
      json({}),
      json({}),
    )
    expect(await plays(fn)).toEqual([{ name: "Radiohead", plays: 1 }])
  })

  it("carries real play counts: all-time playcount from top artists, scrobbles counted for recent-only artists (#215)", async () => {
    const { fn } = fakeFetch(
      json({ topartists: { artist: [{ name: "Radiohead", playcount: "500" }, { name: "Burial", playcount: "2" }] } }),
      json({ recenttracks: { track: [
        { artist: { "#text": "Burial" } }, { artist: { "#text": "Burial" } }, { artist: { "#text": "Burial" } },
        { artist: { "#text": "New Band" } }, { artist: { "#text": "New Band" } },
        { artist: { "#text": "Radiohead" } },
      ] } }),
      json({}),
      json({}),
    )
    expect(await plays(fn)).toEqual([
      { name: "Radiohead", plays: 500 },
      { name: "Burial", plays: 3 }, // never below what the recent tracks prove
      { name: "New Band", plays: 2 },
    ])
  })
})

describe("fetchLastfmPlays: six months, hidden and unknown users (#242)", () => {
  const top = () => json({ topartists: { artist: [{ name: "Old", playcount: "500" }] } })
  it("a 200 that is not JSON fails the read; the six-month and one-year lists get a second try", async () => {
    const html = () => new Response("<html>busy</html>", { status: 200 })
    const recent = () => json({ recenttracks: { track: [] } })
    const half = () => json({ topartists: { artist: [{ name: "New", playcount: "40" }] } })
    await expect(plays(fakeFetch(html(), recent(), half()).fn)).rejects.toThrow()
    const retried = fakeFetch(top(), recent(), html(), html(), half(), half())
    expect(await plays(retried.fn)).toContainEqual({ name: "New", plays: 40, year: 40, recent: 40 })
  })

  it("reads the all-time list on past the first 500 while artists still count as known", async () => {
    const full = { artist: Array.from({ length: 500 }, (_, i) => ({ name: `A${i}`, playcount: "20" })) }
    const { fn, calls } = fakeFetch(json({ topartists: full }), json({ recenttracks: { track: [] } }), json({}), json({}), json({ topartists: { artist: [{ name: "Deep", playcount: "9" }] } }), json({}), json({}), json({}))
    const all = await plays(fn)
    expect(all).toHaveLength(501)
    expect(all).toContainEqual({ name: "Deep", plays: 9 })
    expect(calls[0].url).toContain("page=1")
    expect(calls[4].url).toContain("page=2")
  })

  it("one of the two recent lists is enough; without both it says so, with the all-time list", async () => {
    const list = () => json({ topartists: { artist: [{ name: "New", playcount: "40" }] } })
    const tracks = () => json({ recenttracks: { track: [] } })
    const one = fakeFetch(top(), tracks(), json({}, 500), list(), json({}, 500))
    expect(await plays(one.fn)).toContainEqual({ name: "New", plays: 40, year: 40 })
    const none = fakeFetch(top(), tracks(), json({}, 500), json({}, 500), json({}, 500), json({}, 500))
    await expect(plays(none.fn)).rejects.toMatchObject({ plays: [{ name: "Old", plays: 500 }] })
    const emptyHalf = fakeFetch(top(), tracks(), json({ topartists: { artist: [] } }), json({}, 500), json({}, 500))
    await expect(plays(emptyHalf.fn)).rejects.toMatchObject({ plays: [{ name: "Old", plays: 500 }] })
  })

  it("adds the six-month plays, also for an artist missing from the all-time list", async () => {
    const { fn } = fakeFetch(top(), json({ recenttracks: { track: [] } }), json({ topartists: { artist: [{ name: "Old", playcount: "3" }, { name: "New", playcount: "40" }] } }), json({}))
    expect(await plays(fn)).toEqual([{ name: "Old", plays: 500, recent: 3 }, { name: "New", plays: 40, recent: 40 }])
  })
  it("hidden recent tracks do not fail the pull", async () => {
    const { fn } = fakeFetch(json({ topartists: { artist: [{ name: "Old", playcount: "500" }] } }), json({ error: 17, message: "Login required" }, 403), json({}), json({}))
    expect(await plays(fn)).toEqual([{ name: "Old", plays: 500 }])
  })
  it.each([[6, 404, "not_found"], [17, 403, "private"]])("error %i (HTTP %i) → %s", async (error, status, code) => {
    const { fn } = fakeFetch(json({ error, message: "x" }, status), json({}), json({}))
    await expect(plays(fn)).rejects.toMatchObject({ code })
  })
  it("a 404 without an error code is an unknown user too", async () => {
    const { fn } = fakeFetch(new Response("<html>gone</html>", { status: 404 }), json({}), json({}))
    await expect(plays(fn)).rejects.toMatchObject({ code: "not_found" })
  })
})

