import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createRouteFakeDb } from "@/lib/api/__fixtures__/route-fake-db"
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
vi.mock("@/lib/history/lastfm", () => ({ fetchLastfmPlays: (u: string) => lastfmPlays(u) }))
vi.mock("@/lib/lastfm", () => ({ lastfm: { artistInfo: (n: string) => artistInfo(n) } }))

const afters: Array<() => unknown> = []
vi.mock("next/server", async (orig) => ({ ...(await orig<object>()), after: (fn: () => unknown) => afters.push(fn) }))

import { pullHistory, refreshStaleHistories, type PullTrigger } from "./pull"

const DAY = 86_400_000
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
let db: ReturnType<typeof createRouteFakeDb>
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
const finish = () => Promise.all(afters.splice(0).map((run) => run()))

beforeEach(() => {
  db = createRouteFakeDb({ users: [{ id: "u1", lastfm_username: null, statsfm_username: "enc:me", lastfm_taste: null, statsfm_taste: null, last_accumulated_statsfm_at: null, last_accumulated_lastfm_at: null }] })
  saveListens.mockClear()
  resolveListens.mockClear()
  afters.length = 0
  lastfmPlays.mockReset()
  artistInfo.mockReset().mockResolvedValue({ genres: ["black metal"], popularity: 1 })
  vi.spyOn(console, "error").mockImplementation(() => {})
  vi.spyOn(console, "log").mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("pullHistory", () => {
  it("stats.fm: stores favourites and known artists at once, by name only (#168); ids come in finish()", async () => {
    statsfm(200, [item("Fav", 400, ["black metal"]), item("Once", 1)], [item("Fresh", 15, ["jazz"])], [item("Fresh", 20, ["jazz"]), item("Fav", 6, ["black metal"])])
    const res = await pull()
    expect(res).toMatchObject({ count: 3 })
    expect(res.error).toBeUndefined()
    expect(user().statsfm_taste.liked.map((a: { name: string; plays: number; score: number }) => [a.name, a.plays, a.score]))
      .toEqual([["Fav", 400, 6], ["Fresh", 20, 50]])
    expect(resolveListens).not.toHaveBeenCalled()
    await finish()
    expect(resolveListens).toHaveBeenCalledOnce()
    const listens = saveListens.mock.calls[0][3] as Array<Record<string, unknown>>
    expect(listens.map((l) => [l.name, l.plays])).toEqual([["Fav", 400], ["Once", 1], ["Fresh", 20]])
    expect(listens.every((l) => !("spotifyId" in l))).toBe(true)
    expect(artistInfo).not.toHaveBeenCalled()
  })

  it("asks for exactly the past year", async () => {
    statsfm(200, [item("Fav", 400)])
    await pull()
    const urls = vi.mocked(fetch).mock.calls.map(([u]) => String(u))
    const after = Number(urls.find((u) => u.includes("after="))!.match(/after=(\d+)/)![1])
    expect((Date.now() - after) / DAY).toBeCloseTo(365, 2)
  })

  it.each([["six months", [item("Fav", 9)], 500, 27], ["the year", 500, [item("Fav", 9)], 9]])("%s alone will do", async (_n, months, year, score) => {
    statsfm(200, [item("Fav", 400, ["jazz"])], months, year)
    expect((await pull()).error).toBeUndefined()
    expect(user().statsfm_taste.liked[0].score).toBe(score)
  })

  it.each([
    ["a scored row", { name: "Now", plays: 40, score: 40, genres: ["jazz"] }],
    ["a row from before scores", { name: "Now", plays: 40, recent: 40, allTime: false, genres: ["jazz"] }],
  ].flatMap(([n, a]) => [[n, a, 500], [n, a, []]] as const))("no year list keeps %s and saves known artists; the pull stays due", async (_n, now, months) => {
    const old = { at: "2026-12-01T00:00:00.000Z", count: 9, liked: [now] }
    user().statsfm_taste = old
    statsfm(200, [item("Fav", 400)], months as number | unknown[], 500)
    expect(await pull()).toMatchObject({ at: old.at, error: "unavailable" })
    expect(user().statsfm_taste).toEqual({ ...old, error: "unavailable" })
    expect(saveListens).toHaveBeenCalledOnce()
  })

  it("the same on a first pull stores lifetime favourites as old ones, still due", async () => {
    statsfm(200, [item("Fav", 400, ["jazz"])], 500, 500)
    await pull()
    expect(user().statsfm_taste).toMatchObject({ at: null, error: "unavailable", liked: [{ name: "Fav", score: 0 }] })
    expect(saveListens).toHaveBeenCalledOnce()
  })

  it("no plays this year is an answer: what they played before is no longer current", async () => {
    user().statsfm_taste = { at: "2026-12-01T00:00:00.000Z", count: 9, liked: [{ name: "Now", plays: 200, score: 40, genres: [] }] }
    statsfm(200, [item("Now", 200)])
    expect((await pull()).error).toBeUndefined()
    expect(user().statsfm_taste.liked).toMatchObject([{ name: "Now", score: 0 }])
  })

  it("reads stats.fm's lifetime list past the first 500, and saves those artists as known", async () => {
    const first = Array.from({ length: 500 }, (_, i) => item(`A${i}`, 20))
    const fetch = vi.fn(async (url: string) => new Response(JSON.stringify({
      items: !url.includes("range=lifetime") ? [] : url.includes("offset=0&") ? first : url.includes("offset=500&") ? [item("Deep", 9)] : [],
    })))
    vi.stubGlobal("fetch", fetch)
    expect((await pull()).count).toBe(501)
    expect(saveListens.mock.calls[0][3]).toContainEqual(expect.objectContaining({ name: "Deep", plays: 9 }))
    // Without it stats.fm sorts by listening time, and reading would stop too early.
    expect(fetch.mock.calls.every(([url]) => url.includes("orderBy=COUNT"))).toBe(true)
  })

  it("Last.fm gives no genres: finish() looks them up", async () => {
    Object.assign(user(), { lastfm_username: "enc:me" })
    lastfmPlays.mockResolvedValue([{ name: "Fav", plays: 400 }])
    expect(await pullHistory(db.client, "u1", "lastfm", "enc:me", "nightly")).toMatchObject({ count: 1 })
    expect(user().lastfm_taste.liked[0].genres).toEqual(["black-metal"])
  })

  it.each([[404, "not_found"], [403, "private"], [500, "unavailable"], [200, "empty"]])(
    "HTTP %i → %s, and the last good favourites stay in use",
    async (status, code) => {
      const old = { at: "2026-11-01T00:00:00.000Z", count: 9, liked: [{ name: "Kept" }] }
      user().statsfm_taste = old
      statsfm(status, [])
      const res = await pull()
      expect(res).toMatchObject({ error: code, at: old.at, count: 9 })
      expect(user().statsfm_taste).toEqual({ ...old, error: code })
      const wait = Date.parse(user().last_accumulated_statsfm_at) + 15 * 60_000 - Date.now()
      expect(wait).toBeGreaterThan(50_000)
      expect(wait).toBeLessThanOrEqual(60_000)
    },
  )

  it("a good pull clears an old error", async () => {
    user().statsfm_taste = { at: null, count: 0, liked: [], error: "private" }
    statsfm(200, [item("Fav", 400)])
    await pull()
    expect("error" in user().statsfm_taste).toBe(false)
  })

  it("writes nothing for a username the user has since replaced", async () => {
    statsfm(200, [item("Theirs", 400)])
    await pull("enc:old-name")
    await finish()
    expect(user().statsfm_taste).toBeNull()
    expect(saveListens).not.toHaveBeenCalled()
  })

  it("an answer without a list is a failure, and odd rows are skipped", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")))
    expect((await pull()).error).toBe("unavailable")
    statsfm(200, [null, { streams: 500, artist: { name: 7 } }, item("Fav", 400, ["jazz"])])
    expect(await pull()).toMatchObject({ count: 1 })
  })

  it("known artists failing to save keeps the favourites but leaves the pull due again", async () => {
    statsfm(200, [item("Fav", 400, ["jazz"])])
    saveListens.mockRejectedValueOnce(new Error("timeout"))
    expect(await pull()).toMatchObject({ at: null, error: "unavailable" })
    expect(user().statsfm_taste).toMatchObject({ at: null, liked: [{ name: "Fav" }] })
  })

  it("a name changed before the slow half stops it", async () => {
    statsfm(200, [item("Theirs", 400, ["jazz"])])
    expect((await pull()).error).toBeUndefined()
    user().statsfm_username = "enc:other"
    await finish()
    expect(resolveListens).not.toHaveBeenCalled()
  })

  it("favourites it could not read back are never overwritten", async () => {
    const old = { at: "2026-11-01T00:00:00.000Z", count: 9, liked: [{ name: "Kept" }] }
    user().statsfm_taste = old
    statsfm(500, [])
    const from = db.client.from
    db.client.from = (t: string) => {
      const q = from(t)
      const select = q.select
      q.select = (cols: string) => (cols === "statsfm_taste"
        ? { eq: () => ({ maybeSingle: async () => ({ data: null, error: { message: "timeout" } }) }) }
        : select(cols))
      return q
    }
    expect((await pull()).error).toBe("unavailable")
    expect(user().statsfm_taste).toEqual(old)
  })
})

describe("pullHistory on connect", () => {
  const connect = (name: string) => {
    user().lastfm_username = `enc:${name}` // the route saves the name first
    return pullHistory(db.client, "u1", "lastfm", `enc:${name}`, "connect")
  }
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("answers with the pull, and leaves the slow half for 20 s after it: the first Feed goes first", async () => {
    lastfmPlays.mockResolvedValue([{ name: "Fav", plays: 400 }])
    expect(await connect("new")).toMatchObject({ count: 1 })
    expect(user().last_accumulated_lastfm_at).not.toBeNull()
    const background = finish()
    await vi.advanceTimersByTimeAsync(19_000)
    expect(resolveListens).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2000)
    await background
    expect(resolveListens).toHaveBeenCalledOnce()
  })

  it("after quick changes only the last name is pulled, once the 15 s gap has passed", async () => {
    lastfmPlays.mockResolvedValue([{ name: "Fav", plays: 400 }])
    expect(await connect("one")).toMatchObject({ count: 1 })
    expect(await connect("two")).toBe("cooling")
    expect(await connect("three")).toBe("cooling")
    expect(lastfmPlays.mock.calls.flat()).toEqual(["one"])
    const background = finish()
    await vi.advanceTimersByTimeAsync(14_000)
    expect(lastfmPlays.mock.calls.flat()).toEqual(["one"])
    await vi.advanceTimersByTimeAsync(7000)
    await background
    expect(lastfmPlays.mock.calls.flat()).toEqual(["one", "three"])
  })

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

describe("pullHistory on Sync now", () => {
  it("claims a 15 minute cooldown before the pull", async () => {
    statsfm(200, [item("Fav", 400)])
    await pull()
    user().last_accumulated_statsfm_at = ago(14 * 60_000)
    expect(await pullHistory(db.client, "u1", "statsfm", "enc:me", "sync")).toBe("cooling")
    user().last_accumulated_statsfm_at = ago(15 * 60_000)
    expect(await pullHistory(db.client, "u1", "statsfm", "enc:me", "sync")).toMatchObject({ count: 1 })
  })

  it("a username it cannot read is not pulled and claims nothing", async () => {
    expect(await pullHistory(db.client, "u1", "statsfm", "bad", "sync")).toBe("unreadable")
    expect(await pullHistory(db.client, "u1", "statsfm", null, "sync")).toBe("unreadable")
    expect(user().last_accumulated_statsfm_at).toBeNull()
  })
})

describe("refreshStaleHistories", () => {
  const u = (id: string, o: object) => ({ id, lastfm_username: null, statsfm_username: null, lastfm_taste: null, statsfm_taste: null, last_accumulated_lastfm_at: null, last_accumulated_statsfm_at: null, ...o })
  const run = (users: object[], stopAt = Date.now() + 60_000) => {
    db = createRouteFakeDb({ users: users as never })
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
