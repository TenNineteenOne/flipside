/** #175 S8: non-string usernames get the route's 400, not a 500 from `.trim()`. */
import { describe, it, expect, vi, beforeEach } from "vitest"
import { createRouteFakeDb } from "@/lib/api/__fixtures__/route-fake-db"

let db: ReturnType<typeof createRouteFakeDb>
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => db.client }))
vi.mock("@/lib/auth", () => ({ safeAuth: vi.fn(async () => ({ user: { id: "u1" } })) }))
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }))

vi.mock("@/lib/crypto/username", () => ({
  encryptUsername: (s: string | null) => (s ? `enc:${s}` : null),
  decryptUsername: (s: string | null) => {
    if (s === "lost-key") throw new Error("no key")
    return s?.replace("enc:", "") ?? null
  },
}))
const afters: Array<() => unknown> = []
vi.mock("next/server", async (orig) => ({ ...(await orig<object>()), after: (fn: () => unknown) => afters.push(fn) }))
const pullHistory = vi.fn()
vi.mock("@/lib/history/pull", () => ({ pullHistory: (...a: unknown[]) => pullHistory(...a) }))

import { PATCH } from "./route"

const call = (body: unknown) =>
  PATCH(new Request("https://flipside.test/api/settings", {
    method: "PATCH",
    headers: { origin: "https://flipside.test", host: "flipside.test" },
    body: JSON.stringify(body),
  }))

beforeEach(() => {
  db = createRouteFakeDb({ users: [{ id: "u1" }] })
})

describe("PATCH /api/settings type guards", () => {
  it.each([5, null, ["x"], { a: 1 }])("lastfmUsername %j → 400", async (v) => {
    const res = await call({ lastfmUsername: v })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "Invalid Last.fm username format" })
  })

  it.each([5, null, true])("statsfmUsername %j → 400", async (v) => {
    const res = await call({ statsfmUsername: v })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "Invalid stats.fm username format" })
  })

  it("JSON null body → 400", async () => {
    expect((await call(null)).status).toBe(400)
  })
})

describe("PATCH /api/settings fame level (#205)", () => {
  it.each([0, 4])("fameLevel %i → 200, saved as fame_level", async (v) => {
    const res = await call({ fameLevel: v })
    expect(res.status).toBe(200)
    expect(db.tables.users[0].fame_level).toBe(v)
  })

  it.each([-1, 5, 2.5, "2", null, true])("fameLevel %j → 400", async (v) => {
    const res = await call({ fameLevel: v })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "fameLevel must be an integer between 0 and 4" })
  })

  it.each(["playThreshold", "popularityCurve", "undergroundMode", "deepDiscovery", "adventurous"])(
    "retired key %s rejects the whole patch → 400",
    async (key) => {
      const res = await call({ fameLevel: 1, [key]: true })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: `${key} is no longer a setting` })
      expect(db.tables.users[0].fame_level).toBeUndefined()
    },
  )
})

describe("PATCH /api/settings deleted account", () => {
  it("401s instead of reporting success when the users row is gone", async () => {
    db = createRouteFakeDb({ users: [] })
    expect((await call({ fameLevel: 1 })).status).toBe(401)
  })
})

describe("PATCH /api/settings selectedGenres", () => {
  it("drops empty strings and duplicates, keeping order", async () => {
    const res = await call({ selectedGenres: ["rock", "", "jazz", "rock"] })
    expect(res.status).toBe(200)
    expect(db.tables.users[0].selected_genres).toEqual(["rock", "jazz"])
  })

  it("a NUL character → 400, not a database 500", async () => {
    expect((await call({ selectedGenres: ["ro\u0000ck"] })).status).toBe(400)
  })
})

describe("PATCH /api/settings Feed wipe (#243)", () => {
  const queued = () => ({
    users: [{ id: "u1", selected_genres: ["rock", "retired-tag", "jazz"], feed_artist_ids: ["waiting"] }],
    recommendation_cache: [
      { user_id: "u1", artist_id: "waiting", seen_at: null },
      { user_id: "u1", artist_id: "met", seen_at: "2026-10-01T00:00:00Z" },
      { user_id: "u2", artist_id: "theirs", seen_at: null },
    ],
  })
  const feed = () => ({ rows: db.tables.recommendation_cache.map((r) => r.artist_id), list: db.tables.users[0].feed_artist_ids })
  const untouched = { rows: ["waiting", "met", "theirs"], list: ["waiting"] }

  it.each([
    ["dropping a retired genre", ["rock", "jazz"], false],
    ["re-sending the list reordered", ["jazz", "retired-tag", "rock"], false],
    ["removing a current genre", ["rock"], true],
  ])("%s", async (_name, next, wipes) => {
    db = createRouteFakeDb(queued())
    expect((await call({ selectedGenres: next })).status).toBe(200)
    expect(feed()).toEqual(wipes ? { rows: ["met", "theirs"], list: null } : untouched)
  })

  it("how famous? changes the next batch only (#205)", async () => {
    db = createRouteFakeDb(queued())
    expect((await call({ fameLevel: 0, preferredMusicPlatform: "spotify" })).status).toBe(200)
    expect(feed()).toEqual(untouched)
  })

  it("a wipe that fails keeps the list, and the setting is saved all the same", async () => {
    db = createRouteFakeDb(queued(), { recommendation_cache: "delete" })
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    expect((await call({ selectedGenres: ["rock"] })).status).toBe(200)
    expect(db.tables.users[0].selected_genres).toEqual(["rock"])
    expect(feed()).toEqual(untouched)
    expect(log).toHaveBeenCalled()
    log.mockRestore()
  })
})

describe("PATCH /api/settings connecting a source (#242)", () => {
  beforeEach(() => {
    afters.length = 0
    pullHistory.mockReset()
    db = createRouteFakeDb({ users: [{ id: "u1", statsfm_username: "enc:old", statsfm_taste: { liked: [1] }, lastfm_taste: { liked: [2] } }] })
  })

  it("saves the name, drops only that source's old favourites, and reports the pull", async () => {
    const finish = vi.fn()
    pullHistory.mockResolvedValue({ at: "now", count: 3, finish })
    const res = await call({ statsfmUsername: " new " })
    expect(await res.json()).toEqual({ success: true, history: { statsfm: { at: "now", count: 3 } } })
    expect(db.tables.users[0]).toMatchObject({ statsfm_username: "enc:new", statsfm_taste: null, lastfm_taste: { liked: [2] } })
    expect(pullHistory.mock.calls[0].slice(1)).toEqual(["u1", "statsfm", "new", "enc:new"])
    vi.useFakeTimers()
    const background = afters[0]()
    await vi.advanceTimersByTimeAsync(19_000)
    expect(finish).not.toHaveBeenCalled() // the first Feed goes first
    await vi.advanceTimersByTimeAsync(2000)
    await background
    vi.useRealTimers()
    expect(finish).toHaveBeenCalledOnce()
  })

  it("re-sending the saved name keeps its favourites and pulls nothing", async () => {
    expect((await call({ statsfmUsername: "old" })).status).toBe(200)
    expect(db.tables.users[0].statsfm_taste).toEqual({ liked: [1] })
    expect(pullHistory).not.toHaveBeenCalled()
  })

  it("a name whose key is lost can be entered again", async () => {
    db.tables.users[0].statsfm_username = "lost-key"
    pullHistory.mockResolvedValue({ at: "now", count: 3, finish: vi.fn() })
    expect((await call({ statsfmUsername: "old" })).status).toBe(200)
    expect(pullHistory).toHaveBeenCalledOnce()
  })

  it("after quick changes only the last name is pulled, once the gap has passed", async () => {
    vi.useFakeTimers()
    pullHistory.mockResolvedValue({ at: "now", count: 3, finish: vi.fn() })
    await call({ statsfmUsername: "one" })
    await call({ statsfmUsername: "two" })
    await call({ statsfmUsername: "three" })
    expect(db.tables.users[0].statsfm_username).toBe("enc:three")
    expect(pullHistory).toHaveBeenCalledOnce()
    const background = Promise.all(afters.map((run) => run()))
    await vi.advanceTimersByTimeAsync(21_000)
    await background
    vi.useRealTimers()
    expect(pullHistory.mock.calls.map((c) => c[3])).toEqual(["one", "three"])
  })

  it("does not hold the answer for a slow source", async () => {
    vi.useFakeTimers()
    try {
      pullHistory.mockReturnValue(new Promise(() => {}))
      const pending = call({ statsfmUsername: "new" })
      await vi.advanceTimersByTimeAsync(8100)
      expect(await (await pending).json()).toEqual({ success: true, history: {} })
    } finally {
      vi.useRealTimers()
    }
  })

  it("disconnecting clears the favourites and pulls nothing", async () => {
    expect((await call({ statsfmUsername: "" })).status).toBe(200)
    expect(db.tables.users[0]).toMatchObject({ statsfm_username: null, statsfm_taste: null })
    expect(pullHistory).not.toHaveBeenCalled()
  })
})
