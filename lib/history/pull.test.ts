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
  decryptUsername: (s: string) => {
    if (s.startsWith("bad")) throw new Error("no key")
    return s.replace("enc:", "")
  },
}))
const userArtistPlays = vi.fn()
const artistInfo = vi.fn()
vi.mock("@/lib/lastfm", () => ({
  lastfm: { userArtistPlays: (u: string) => userArtistPlays(u), artistInfo: (n: string) => artistInfo(n) },
}))

import { pullHistory, refreshStaleHistories } from "./pull"

const DAY = 86_400_000
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
let db: ReturnType<typeof createRouteFakeDb>
const user = () => db.tables.users[0]

const statsfm = (status: number, lifetime: unknown[], months: unknown[] | number = []) =>
  vi.stubGlobal("fetch", vi.fn(async (url: string) =>
    url.includes("range=months")
      ? new Response(JSON.stringify({ items: Array.isArray(months) ? months : [] }), { status: Array.isArray(months) ? 200 : months })
      : new Response(JSON.stringify({ items: lifetime }), { status })))
const item = (name: string, streams: number | null, genres: string[] = []) =>
  ({ streams, artist: { name, genres, externalIds: { spotify: ["sp"] } } })
const pull = (stored = "enc:me") => pullHistory(db.client, "u1", "statsfm", "me", stored)

beforeEach(() => {
  db = createRouteFakeDb({ users: [{ id: "u1", lastfm_username: null, statsfm_username: "enc:me", lastfm_taste: null, statsfm_taste: null, last_accumulated_statsfm_at: null, last_accumulated_lastfm_at: null }] })
  saveListens.mockClear()
  resolveListens.mockClear()
  userArtistPlays.mockReset()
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
    statsfm(200, [item("Fav", 400, ["black metal"]), item("Once", 1)], [item("Fresh", 15, ["jazz"])])
    const res = await pull()
    expect(res).toMatchObject({ count: 3 })
    expect(res.error).toBeUndefined()
    expect(user().statsfm_taste.liked.map((a: { name: string; recent: number; allTime: boolean }) => [a.name, a.allTime, a.recent]))
      .toEqual([["Fav", true, 0], ["Fresh", false, 15]])
    expect(resolveListens).not.toHaveBeenCalled()
    await res.finish()
    const listens = saveListens.mock.calls[0][3] as Array<Record<string, unknown>>
    expect(listens.map((l) => [l.name, l.plays])).toEqual([["Fav", 400], ["Once", 1], ["Fresh", 15]])
    expect(listens.every((l) => !("spotifyId" in l))).toBe(true)
    expect(artistInfo).not.toHaveBeenCalled()
  })

  it("the recent list failing still leaves the lifetime favourites", async () => {
    statsfm(200, [item("Fav", 400, ["jazz"])], 500)
    expect((await pull()).error).toBeUndefined()
    expect(user().statsfm_taste.liked).toHaveLength(1)
  })

  it("Last.fm gives no genres: finish() looks them up", async () => {
    Object.assign(user(), { lastfm_username: "enc:me" })
    userArtistPlays.mockResolvedValue([{ name: "Fav", plays: 400 }])
    const res = await pullHistory(db.client, "u1", "lastfm", "me", "enc:me")
    await res.finish()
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
    await (await pull("enc:old-name")).finish()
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
    const { finish, error } = await pull()
    expect(error).toBeUndefined()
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

describe("refreshStaleHistories", () => {
  const u = (id: string, o: object) => ({ id, lastfm_username: null, statsfm_username: null, lastfm_taste: null, statsfm_taste: null, last_accumulated_lastfm_at: null, last_accumulated_statsfm_at: null, ...o })
  const run = (users: object[], stopAt = Date.now() + 60_000) => {
    db = createRouteFakeDb({ users: users as never })
    userArtistPlays.mockImplementation(async (name: string) => {
      if (name === "gone") throw new SourceError("not_found", "x")
      return [{ name: "Fav", plays: 400 }]
    })
    return refreshStaleHistories(db.client, stopAt)
  }
  const t = (age: number, o = {}) => ({ at: ago(age), count: 1, liked: [], ...o })

  it("pulls never-pulled and month-old sources; skips fresh, unconnected and unreadable ones", async () => {
    const ran = await run([
      u("never", { lastfm_username: "enc:never" }),
      u("old", { lastfm_username: "enc:old", lastfm_taste: t(31 * DAY) }),
      u("fresh", { lastfm_username: "enc:fresh", lastfm_taste: t(5 * DAY) }),
      u("none", {}),
      u("broken", { lastfm_username: "bad" }),
    ])
    expect(ran).toBe(2)
    expect(userArtistPlays.mock.calls.flat()).toEqual(["never", "old"])
  })

  it("a source that keeps failing waits behind the rest, and one failure does not stop the run", async () => {
    await run([
      u("a", { lastfm_username: "enc:gone", lastfm_taste: { at: null, count: 0, liked: [], error: "not_found" } }),
      u("b", { lastfm_username: "enc:b", lastfm_taste: t(40 * DAY) }),
    ])
    expect(userArtistPlays.mock.calls.flat()).toEqual(["b", "gone"])
  })

  it("stops at ten a night, and at the deadline", async () => {
    const many = Array.from({ length: 12 }, (_, i) => u(`u${i}`, { lastfm_username: `enc:n${i}` }))
    expect(await run(many)).toBe(10)
    expect(await run(many, Date.now() - 1)).toBe(0)
  })
})
