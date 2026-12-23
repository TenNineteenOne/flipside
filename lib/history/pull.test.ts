/** What a pull writes is checked in pull.check.ts; here: the stats.fm request, the connect wait, and which sources the nightly refresh picks. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createFakeSupabase } from "@/lib/recommendation/__fixtures__/fake-supabase"
import { SourceError } from "./source-status"

const saveListens = vi.fn(async (..._a: unknown[]) => {})
const resolveListens = vi.fn(async (..._a: unknown[]) => {})
vi.mock("@/lib/history/ingest", () => ({
  saveListens: (...a: unknown[]) => saveListens(...a),
  resolveListens: (...a: unknown[]) => resolveListens(...a),
}))
vi.mock("@/lib/crypto/username", () => ({
  decryptUsername: (s: string | null) => {
    if (s?.startsWith("bad")) throw new Error("no key")
    return s?.replace("enc:", "") ?? null
  },
}))
const lastfmPlays = vi.fn()
const artistInfo = vi.fn()
const prefetch = vi.fn()
vi.mock("@/lib/history/lastfm", () => ({ fetchLastfmPlays: (u: string) => lastfmPlays(u) }))
vi.mock("@/lib/lastfm", () => ({
  lastfm: { artistInfo: (n: string) => artistInfo(n), prefetch: (k: string, n: string[]) => prefetch(k, n) },
}))

const afters: Array<() => unknown> = []
vi.mock("next/server", async (orig) => ({ ...(await orig<object>()), after: (fn: () => unknown) => afters.push(fn) }))

import { pullHistory, refreshStaleHistories, type PullTrigger } from "./pull"
import { cached, prefetchCacheRows, type CacheStore } from "@/lib/lastfm/cache"

const DAY = 86_400_000
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
let db: ReturnType<typeof createFakeSupabase>
const user = () => db.tables.users[0]

const statsfm = (status: number, lifetime: unknown[], months: unknown[] | number = [], year: unknown[] | number = []) =>
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.includes("range=lifetime")) return new Response(JSON.stringify({ items: lifetime }), { status })
    const window = url.includes("range=months") ? months : year
    return new Response(JSON.stringify({ items: Array.isArray(window) ? window : [] }), { status: Array.isArray(window) ? 200 : window })
  }))
const item = (name: string, streams: number | null, genres: string[] = []) =>
  ({ streams, artist: { name, genres, externalIds: { spotify: ["sp"] } } })
/** A pull on "Sync now" (cooldown cleared first); `finish()` runs what it left for after the response. */
const pull = async (stored = "enc:me", trigger: PullTrigger = "sync") => {
  user().last_accumulated_statsfm_at = null
  const res = await pullHistory(db.client, "u1", "statsfm", stored, trigger)
  if (typeof res === "string") throw new Error(`no pull: ${res}`)
  return res
}

beforeEach(() => {
  db = createFakeSupabase({ users: [{ id: "u1", lastfm_username: null, statsfm_username: "enc:me", lastfm_taste: null, statsfm_taste: null, last_accumulated_statsfm_at: null, last_accumulated_lastfm_at: null }] })
  saveListens.mockClear()
  resolveListens.mockClear()
  afters.length = 0
  lastfmPlays.mockReset()
  artistInfo.mockReset().mockResolvedValue({ genres: ["black metal"], popularity: 1 })
  prefetch.mockReset().mockResolvedValue(undefined)
  vi.spyOn(console, "error").mockImplementation(() => {})
  vi.spyOn(console, "log").mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("pullHistory", () => {
  it("asks for exactly the past year", async () => {
    statsfm(200, [item("Fav", 400)])
    await pull()
    const urls = vi.mocked(fetch).mock.calls.map(([u]) => String(u))
    const after = Number(urls.find((u) => u.includes("after="))!.match(/after=(\d+)/)![1])
    expect((Date.now() - after) / DAY).toBeCloseTo(365, 2)
  })

  it("an answer without a list is a failure, and odd rows are skipped", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")))
    expect((await pull()).error).toBe("unavailable")
    statsfm(200, [null, { streams: 500, artist: { name: 7 } }, item("Fav", 400, ["jazz"])])
    expect(await pull()).toMatchObject({ count: 1 })
  })
})

describe("finish", () => {
  it("reads every genre lookup's cache row in one SELECT, not one each", async () => {
    const reads = vi.fn(async () => null)
    const readMany = vi.fn(async () => new Map())
    const store: CacheStore = { read: reads, readMany, write: async () => {} }
    artistInfo.mockImplementation((n: string) => cached("getInfo", n, async () => ({ genres: [], popularity: 1 }), store))
    prefetch.mockImplementation((k: "getInfo", n: string[]) => prefetchCacheRows(k, n, store))
    statsfm(200, Array.from({ length: 30 }, (_, i) => item(`Fav ${i}`, 400)))
    await pull()
    await afters[0]()
    expect(artistInfo).toHaveBeenCalledTimes(30)
    expect(readMany).toHaveBeenCalledTimes(1)
    expect(reads).not.toHaveBeenCalled()
  })
})

describe("pullHistory when our own database fails (#352)", () => {
  it("is reported as a storage failure, not as the source not answering", async () => {
    statsfm(200, [item("Fav", 400)])
    saveListens.mockRejectedValueOnce(new Error("Batch insert error: db down"))
    expect((await pull()).error).toBe("storage")
  })
})

describe("pullHistory on connect", () => {
  const connect = (name: string) => {
    user().lastfm_username = `enc:${name}` // the route saves the name first
    return pullHistory(db.client, "u1", "lastfm", `enc:${name}`, "connect")
  }
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("does not hold the answer past 8 s for a slow source", async () => {
    lastfmPlays.mockReturnValue(new Promise(() => {}))
    const pending = connect("new")
    await vi.advanceTimersByTimeAsync(7900)
    let answered = false
    void pending.then(() => { answered = true })
    await vi.advanceTimersByTimeAsync(0)
    expect(answered).toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    expect(await pending).toBe("pending")
  })
})

describe("refreshStaleHistories", () => {
  const u = (id: string, o: object) => ({ id, lastfm_username: null, statsfm_username: null, lastfm_taste: null, statsfm_taste: null, last_accumulated_lastfm_at: null, last_accumulated_statsfm_at: null, ...o })
  const run = (users: object[], stopAt = Date.now() + 60_000) => {
    db = createFakeSupabase({ users: users as never })
    lastfmPlays.mockImplementation(async (name: string) => {
      if (name === "gone") throw new SourceError("not_found", "x")
      return [{ name: "Fav", plays: 400 }]
    })
    return refreshStaleHistories(db.client, stopAt)
  }
  const t = (age: number, o = {}) => ({ at: ago(age), count: 1, liked: [], ...o })

  it("pulls never-pulled and week-old sources and ones without scores; skips fresh, unconnected and unreadable ones", async () => {
    const ran = await run([
      u("never", { lastfm_username: "enc:never" }),
      u("old", { lastfm_username: "enc:old", lastfm_taste: t(8 * DAY) }),
      u("unscored", { lastfm_username: "enc:unscored", lastfm_taste: t(DAY, { liked: [{ name: "Fav", plays: 400, recent: 0, allTime: true, genres: [] }] }) }),
      u("fresh", { lastfm_username: "enc:fresh", lastfm_taste: t(5 * DAY) }),
      u("none", {}),
      u("broken", { lastfm_username: "bad" }),
    ])
    expect(ran).toBe(3)
    expect(lastfmPlays.mock.calls.flat()).toEqual(["never", "old", "unscored"])
  })

  it("a source that keeps failing waits behind the rest, and one failure does not stop the run", async () => {
    await run([
      u("a", { lastfm_username: "enc:gone", lastfm_taste: { at: null, count: 0, liked: [], error: "not_found" } }),
      u("b", { lastfm_username: "enc:b", lastfm_taste: t(40 * DAY) }),
    ])
    expect(lastfmPlays.mock.calls.flat()).toEqual(["b", "gone"])
  })

  it("stops at ten a night, and at the deadline", async () => {
    const many = Array.from({ length: 12 }, (_, i) => u(`u${i}`, { lastfm_username: `enc:n${i}` }))
    expect(await run(many)).toBe(10)
    expect(await run(many, Date.now() - 1)).toBe(0)
  })
})
