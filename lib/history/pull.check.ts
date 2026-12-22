/** Pulling a source's history on the real schema: what lands in users.*_taste, last_accumulated_*_at and listened_artists. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { admin, cleanup, countingClient, kit, newUser, type U } from "@/lib/feed-queue/check-kit"
import type { PullTrigger } from "./pull"

// check-setup fakes the pull for every check; this one needs the real one. Last.fm and stats.fm are the outside sources.
vi.mock("@/lib/history/pull", async (orig) => orig())
// A plain function: a rejecting vi.fn() is reported as an unhandled error by vitest.
const lastfm = vi.hoisted(() => ({ answer: async (_u: string): Promise<unknown[]> => [], asked: [] as string[] }))
vi.mock("@/lib/history/lastfm", () => ({ fetchLastfmPlays: (u: string) => (lastfm.asked.push(u), lastfm.answer(u)) }))

const { pullHistory } = await import("./pull")
const realFetch = globalThis.fetch
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()

let u: U
beforeEach(async () => {
  u = await newUser({ statsfm_username: "me" })
  lastfm.asked.length = 0
  vi.spyOn(console, "error").mockImplementation(() => {})
  vi.spyOn(console, "log").mockImplementation(() => {})
})
afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await cleanup()
})

const user = async () => (await admin.from("users").select("*").eq("id", u.id).single()).data!
const listens = async () => (await admin.from("listened_artists").select("*").eq("user_id", u.id).order("lastfm_artist_name")).data!
/** A name as the check wrote it, without the tag that lets cleanup find the artists it makes. */
const bare = (name: string) => name.replace(`${u.tag}-`, "")
const taste = async (source: "statsfm" | "lastfm" = "statsfm") => (await user())[`${source}_taste`]

/** stats.fm answers; everything else (the database) goes through. */
const statsfm = (status: number, lifetime: unknown[], months: unknown[] | number = [], year: unknown[] | number = []) =>
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (!url.startsWith("https://api.stats.fm/")) return realFetch(input, init)
    if (url.includes("range=lifetime")) return new Response(JSON.stringify({ items: tagged(lifetime) }), { status })
    const window = url.includes("range=months") ? months : year
    return new Response(JSON.stringify({ items: Array.isArray(window) ? tagged(window) : [] }), { status: Array.isArray(window) ? 200 : window })
  }))
const item = (name: string, streams: number | null, genres: string[] = []) =>
  ({ streams, artist: { name, genres, externalIds: { spotify: ["sp"] } } })
/** The names get the user's tag as stats.fm answers, so the artists the resolve pass makes are cleaned up. */
const tagged = (items: unknown) => (Array.isArray(items) ? items.map((i: ReturnType<typeof item>) => ({ ...i, artist: { ...i.artist, name: `${u.tag}-${i.artist.name}` } })) : items)
/** A pull on "Sync now" (cooldown cleared first). */
const pull = async (stored = "me", trigger: PullTrigger = "sync") => {
  await admin.from("users").update({ last_accumulated_statsfm_at: null }).eq("id", u.id)
  const res = await pullHistory(countingClient(), u.id, "statsfm", stored, trigger)
  if (typeof res === "string") throw new Error(`no pull: ${res}`)
  return res
}
/** What the pull left for after the response, all at once. */
const finish = () => Promise.all(kit.takeBackground().map((run) => run()))
const likedOf = async () => (await taste()).liked.map((a: { name: string; plays: number; score: number }) => [bare(a.name), a.plays, a.score])

describe("pullHistory", () => {
  it("stats.fm: stores favourites and known artists at once, by name only (#168); the names are resolved in finish()", async () => {
    statsfm(200, [item("Fav", 400, ["black metal"]), item("Once", 1)], [item("Fresh", 15, ["jazz"])], [item("Fresh", 20, ["jazz"]), item("Fav", 6, ["black metal"])])
    const res = await pull()
    expect(res).toMatchObject({ count: 3 })
    expect(res.error).toBeUndefined()
    expect(await likedOf()).toEqual([["Fav", 400, 6], ["Fresh", 20, 50]])
    expect((await listens()).map((l) => [bare(l.lastfm_artist_name), l.source, l.play_count, l.artist_id, l.id_resolution_attempted_at])).toEqual([
      ["Fav", "statsfm", 400, null, null], ["Fresh", "statsfm", 20, null, null], ["Once", "statsfm", 1, null, null],
    ])
    expect(kit.lastfm.calls.enrich).toEqual([]) // stats.fm gave the genres
    await finish()
    expect((await listens()).every((l) => l.id_resolution_attempted_at !== null)).toBe(true)
  })

  it.each([["six months", [item("Fav", 9)], 500, 27], ["the year", 500, [item("Fav", 9)], 9]])("%s alone will do", async (_n, months, year, score) => {
    statsfm(200, [item("Fav", 400, ["jazz"])], months as unknown[], year as unknown[])
    expect((await pull()).error).toBeUndefined()
    expect((await taste()).liked[0].score).toBe(score)
  })

  it.each([
    ["a scored row", { name: "Now", plays: 40, score: 40, genres: ["jazz"] }],
    ["a row from before scores", { name: "Now", plays: 40, recent: 40, allTime: false, genres: ["jazz"] }],
  ].flatMap(([n, a]) => [[n, a, 500], [n, a, []]] as const))("no year list keeps %s and saves known artists; the pull stays due", async (_n, now, months) => {
    const old = { at: "2026-12-01T00:00:00.000Z", count: 9, liked: [now] }
    await admin.from("users").update({ statsfm_taste: old }).eq("id", u.id)
    statsfm(200, [item("Fav", 400)], months as number | unknown[], 500)
    expect(await pull()).toMatchObject({ at: old.at, error: "unavailable" })
    expect(await taste()).toEqual({ ...old, error: "unavailable" })
    expect((await listens()).map((l) => [bare(l.lastfm_artist_name), l.play_count])).toEqual([["Fav", 400]])
  })

  it("the same on a first pull stores lifetime favourites as old ones, still due", async () => {
    statsfm(200, [item("Fav", 400, ["jazz"])], 500, 500)
    await pull()
    expect(await taste()).toMatchObject({ at: null, error: "unavailable", liked: [{ score: 0 }] })
    expect((await taste()).liked[0].name).toBe(`${u.tag}-Fav`)
    expect(await listens()).toHaveLength(1)
  })

  it("no plays this year is an answer: what they played before is no longer current", async () => {
    await admin.from("users").update({ statsfm_taste: { at: "2026-12-01T00:00:00.000Z", count: 9, liked: [{ name: "Now", plays: 200, score: 40, genres: [] }] } }).eq("id", u.id)
    statsfm(200, [item("Now", 200)])
    expect((await pull()).error).toBeUndefined()
    expect((await taste()).liked).toMatchObject([{ score: 0 }])
  })

  it("reads stats.fm's lifetime list past the first 500, and saves those artists as known", async () => {
    const first = tagged(Array.from({ length: 500 }, (_, i) => item(`A${i}`, 20)))
    const asked: string[] = []
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      if (!url.startsWith("https://api.stats.fm/")) return realFetch(input, init)
      asked.push(url)
      return new Response(JSON.stringify({
        items: !url.includes("range=lifetime") ? [] : url.includes("offset=0&") ? first : url.includes("offset=500&") ? tagged([item("Deep", 9)]) : [],
      }))
    }))
    expect((await pull()).count).toBe(501)
    const rows = await listens()
    expect(rows).toHaveLength(501)
    expect(rows.find((l) => l.lastfm_artist_name === `${u.tag}-Deep`)?.play_count).toBe(9)
    // Without it stats.fm sorts by listening time, and reading would stop too early.
    expect(asked.every((url) => url.includes("orderBy=COUNT"))).toBe(true)
  })

  it("Last.fm gives no genres: finish() looks them up", async () => {
    await admin.from("users").update({ lastfm_username: "me" }).eq("id", u.id)
    kit.lastfm.enrichment.set(`${u.tag}-fav`, { genres: ["black metal"], popularity: 1 })
    lastfm.answer = async () => [{ name: `${u.tag}-Fav`, plays: 400 }]
    expect(await pullHistory(countingClient(), u.id, "lastfm", "me", "nightly")).toMatchObject({ count: 1 })
    expect((await taste("lastfm")).liked[0].genres).toEqual(["black-metal"])
  })

  it.each([[404, "not_found"], [403, "private"], [500, "unavailable"], [200, "empty"]])(
    "HTTP %i → %s, and the last good favourites stay in use",
    async (status, code) => {
      const old = { at: "2026-11-01T00:00:00.000Z", count: 9, liked: [{ name: "Kept" }] }
      await admin.from("users").update({ statsfm_taste: old }).eq("id", u.id)
      statsfm(status, [])
      const res = await pull()
      expect(res).toMatchObject({ error: code, at: old.at, count: 9 })
      expect(await taste()).toEqual({ ...old, error: code })
      const wait = Date.parse((await user()).last_accumulated_statsfm_at) + 15 * 60_000 - Date.now()
      expect(wait).toBeGreaterThan(50_000)
      expect(wait).toBeLessThanOrEqual(60_000)
    },
  )

  it("a good pull clears an old error", async () => {
    await admin.from("users").update({ statsfm_taste: { at: null, count: 0, liked: [], error: "private" } }).eq("id", u.id)
    statsfm(200, [item("Fav", 400)])
    await pull()
    expect("error" in (await taste())).toBe(false)
  })

  it("writes nothing for a username the user has since replaced", async () => {
    statsfm(200, [item("Theirs", 400)])
    await pull("old-name")
    await finish()
    expect(await taste()).toBeNull()
    expect(await listens()).toEqual([])
  })

  it("known artists failing to save keeps the favourites but leaves the pull due again", async () => {
    statsfm(200, [item("Fav", 400, ["jazz"])])
    kit.failing({ table: "listened_artists", method: "POST" })
    expect(await pull()).toMatchObject({ at: null, error: "unavailable" })
    expect(await taste()).toMatchObject({ at: null, liked: [{ name: `${u.tag}-Fav` }] })
  })

  it("a name changed before the slow half stops it", async () => {
    statsfm(200, [item("Theirs", 400, ["jazz"])])
    expect((await pull()).error).toBeUndefined()
    await admin.from("users").update({ statsfm_username: "other" }).eq("id", u.id)
    await finish()
    expect((await listens()).every((l) => l.id_resolution_attempted_at === null)).toBe(true)
  })

  it("favourites it could not read back are never overwritten", async () => {
    const old = { at: "2026-11-01T00:00:00.000Z", count: 9, liked: [{ name: "Kept" }] }
    await admin.from("users").update({ statsfm_taste: old }).eq("id", u.id)
    statsfm(500, [])
    kit.failing({ table: "users", method: "GET", has: "select=statsfm_taste" })
    expect((await pull()).error).toBe("unavailable")
    expect(await taste()).toEqual(old)
  })
})

describe("pullHistory on connect", () => {
  const connect = async (name: string) => {
    await admin.from("users").update({ lastfm_username: name }).eq("id", u.id) // the route saves the name first
    return pullHistory(countingClient(), u.id, "lastfm", name, "connect")
  }
  // Only the clock the pull reads: the database requests are real.
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }))

  it("answers with the pull, and leaves the slow half for 20 s after it: the first Feed goes first", async () => {
    kit.lastfm.enrichment.set(`${u.tag}-fav`, null)
    lastfm.answer = async () => [{ name: `${u.tag}-Fav`, plays: 400 }]
    expect(await connect("new")).toMatchObject({ count: 1 })
    expect((await user()).last_accumulated_lastfm_at).not.toBeNull()
    const background = finish()
    await vi.advanceTimersByTimeAsync(19_000)
    expect((await listens()).map((l) => l.id_resolution_attempted_at)).toEqual([null])
    await vi.advanceTimersByTimeAsync(2000)
    await background
    expect((await listens())[0].id_resolution_attempted_at).not.toBeNull()
  })

  it("after quick changes only the last name is pulled, once the 15 s gap has passed", async () => {
    lastfm.answer = async () => [{ name: `${u.tag}-Fav`, plays: 400 }]
    expect(await connect("one")).toMatchObject({ count: 1 })
    expect(await connect("two")).toBe("cooling")
    expect(await connect("three")).toBe("cooling")
    expect(lastfm.asked).toEqual(["one"])
    const background = finish()
    await vi.advanceTimersByTimeAsync(14_000)
    expect(lastfm.asked).toEqual(["one"])
    await vi.advanceTimersByTimeAsync(7000)
    await background
    expect(lastfm.asked).toEqual(["one", "three"])
  })
})

describe("pullHistory on Sync now", () => {
  it("claims a 15 minute cooldown before the pull", async () => {
    statsfm(200, [item("Fav", 400)])
    await pull()
    const stamp = (ms: number) => admin.from("users").update({ last_accumulated_statsfm_at: ago(ms) }).eq("id", u.id)
    await stamp(14 * 60_000)
    expect(await pullHistory(countingClient(), u.id, "statsfm", "me", "sync")).toBe("cooling")
    await stamp(15 * 60_000)
    expect(await pullHistory(countingClient(), u.id, "statsfm", "me", "sync")).toMatchObject({ count: 1 })
  })

  it("two pulls at once run one: the claim is a single conditional update", async () => {
    statsfm(200, [item("Fav", 400)])
    let second: Awaited<ReturnType<typeof pullHistory>> | undefined
    kit.before({ table: "users", method: "PATCH" }, async () => (second = await pullHistory(countingClient(), u.id, "statsfm", "me", "sync")))
    const first = await pullHistory(countingClient(), u.id, "statsfm", "me", "sync")
    expect([typeof first, typeof second].sort()).toEqual(["object", "string"])
    expect([first, second]).toContain("cooling")
  })

  it("a username it cannot read is not pulled and claims nothing", async () => {
    expect(await pullHistory(countingClient(), u.id, "statsfm", "enc:v1:x", "sync")).toBe("unreadable") // too short to decrypt
    expect(await pullHistory(countingClient(), u.id, "statsfm", null, "sync")).toBe("unreadable")
    expect((await user()).last_accumulated_statsfm_at).toBeNull()
  })
})

