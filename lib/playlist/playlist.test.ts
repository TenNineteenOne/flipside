import { beforeEach, afterEach, describe, expect, it, vi } from "vitest"
import { createRouteFakeDb } from "@/lib/api/__fixtures__/route-fake-db"
import { encryptUsername, decryptUsername, resetKeyCacheForTests } from "@/lib/crypto/username"
import type { Track } from "@/lib/music-provider/types"

let db: ReturnType<typeof createRouteFakeDb>
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => db.client }))
vi.mock("@/lib/auth", () => ({ safeAuth: vi.fn(async () => ({ user: { id: "u1" } })) }))
const build = vi.hoisted(() => vi.fn())
vi.mock("@/lib/recommendation/engine", () => ({ buildRecommendations: build }))
vi.mock("@/lib/colour-extraction", () => ({ extractArtistColor: async () => "#abcdef" }))

import { POST } from "@/app/api/playlist/send/route"
import { GET } from "@/app/api/cron/weekly-playlist/route"
import { normalizeName, pickMatch } from "./match"
import { GET as FEED_GET } from "@/app/api/cron/weekly-feed/route"
import { getPlaylistState, latestWeekday, shareOf } from "./state"
import { easternDay } from "./limit"
import { FeedQueue } from "@/lib/feed-queue"

const track = (id: string, name = `Song ${id}`, previewUrl: string | null = "https://p/x"): Track => ({
  id, name, previewUrl, spotifyTrackId: null, durationMs: 1, albumName: "", albumImageUrl: null, source: "itunes",
})
const card = (n: number, tracks: Track[], user = "u1") => ({
  user_id: user, artist_id: `a${n}`, score: 100 - n, seen_at: null, skip_at: null, why: {},
  expires_at: "2999-01-01T00:00:00.000Z",
  artist_data: { id: `a${n}`, name: `Artist ${n}`, popularity: 1, topTracks: tracks },
})

/** Spotify stand-in: search finds "Song X" as id "sp-Song X" unless it contains "missing". */
let calls: { method: string; path: string; body: string }[]
let onArtist: string[]
let override: (method: string, path: string, body: string) => Response | undefined
const json = (b: unknown, status = 200, headers = {}) => new Response(JSON.stringify(b), { status, headers })
const puts = () => calls.filter((c) => c.method === "PUT")
const uris = (i: number) => JSON.parse(puts()[i].body).uris as string[]

beforeEach(() => {
  vi.stubEnv("USERNAME_ENCRYPTION_KEY", "") // the playlist must not depend on it
  vi.stubEnv("SPOTIFY_GRANT_KEY", Buffer.alloc(32, 7).toString("base64"))
  vi.stubEnv("SPOTIFY_CLIENT_ID", "client")
  vi.stubEnv("FLIPSIDE_SPOTIFY_ACCOUNT_ID", "owner")
  vi.stubEnv("CRON_SECRET", "s")
  resetKeyCacheForTests()
  vi.spyOn(console, "error").mockImplementation(() => {})
  vi.spyOn(console, "log").mockImplementation(() => {})
  build.mockReset().mockResolvedValue({ finish: async () => {} })
  calls = []
  onArtist = []
  override = () => undefined
  let made = 0
  vi.stubGlobal("setTimeout", (f: () => void) => void queueMicrotask(f)) // no real waiting between searches
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const url = new URL(input)
    const c = { method: init.method ?? "GET", path: url.pathname, body: String(init.body ?? "") }
    calls.push(c)
    const o = override(c.method, c.path, c.body)
    if (o) return o
    if (c.path === "/api/token") return json({ access_token: "new-access", expires_in: 3600, refresh_token: "rotated" })
    if (c.path === "/v1/search") {
      const [, , title, artist] = /(track:"(.*)" )?artist:"(.*)"/.exec(url.searchParams.get("q")!)!
      // By artist: their songs, except the ones only a title search finds.
      if (!title) return json({ tracks: { items: onArtist.map((t) => ({ id: `sp-${t}`, name: t, artists: [{ name: artist }] })) } })
      const hits = [{ id: "wrong", name: `${title} (Live)`, artists: [{ name: artist }] }]
      if (!title.includes("missing")) hits.push({ id: `sp-${title}`, name: title, artists: [{ name: artist }] })
      return json({ tracks: { items: hits } })
    }
    if (c.path === "/v1/me/playlists") return json({ id: `pl${++made}` }, 201)
    return json({ snapshot_id: "x" })
  })
  db = createRouteFakeDb({
    users: [{ id: "u1", fame_level: 2, flipside_playlist_id: null, weekly_playlist_opt_in: false, weekly_playlist_updated_at: null, playlist_requested_at: null, feed_artist_ids: null, playlist_artist_ids: null, playlist_day: null, playlist_day_count: 0 }],
    recommendation_cache: [card(1, [track("1"), track("2"), track("3"), track("4")]), card(2, [track("5"), track("6", "missing"), track("7", "no preview", null)])],
    spotify_owner_grant: [{
      client_id: "client", account_id: "owner", refresh_token: encryptUsername("r0", "SPOTIFY_GRANT_KEY"),
      access_token: encryptUsername("live", "SPOTIFY_GRANT_KEY"), access_expires_at: "2999-01-01T00:00:00.000Z",
    }],
  })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const send = () => POST(new Request("https://f.test/api/playlist/send", { method: "POST", headers: { origin: "https://f.test", host: "f.test" } }))
const cron = () => GET(new Request("https://f.test/api/cron/weekly-playlist", { headers: { authorization: "Bearer s" } }))
const user = () => db.tables.users[0]

describe("matching", () => {
  it("folds case, accents, punctuation and feat. credits, but keeps versions apart", () => {
    expect(normalizeName("Señorita (feat. X)")).toBe(normalizeName("SENORITA"))
    expect(normalizeName("Song feat. Y")).toBe("song")
    expect(normalizeName("A & B")).toBe("a and b")
    expect(normalizeName("Song (Live)")).not.toBe(normalizeName("Song"))
    expect(normalizeName("!!!")).toBe("!!!")
    expect(normalizeName("Dancing With Myself")).toBe("dancing with myself")
  })
  it("rejects the right title by another artist", () => {
    const c = { artistName: "Low", track: track("1", "Lies") }
    expect(pickMatch(c, [{ id: "x", name: "Lies", artists: [{ name: "Low Roar" }] }])).toBeNull()
  })
})

describe("POST /api/playlist/send", () => {
  it("sends up to 3 previews per card, skips what has no exact match, and returns the link", async () => {
    const res = await send()
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ playlistUrl: "https://open.spotify.com/playlist/pl1", trackCount: 4, missingArtists: 0, artistIds: ["a1", "a2"], updatesLeft: 4 })
    expect(uris(0)).toEqual(["1", "2", "3", "5"].map((n) => `spotify:track:sp-Song ${n}`))
    expect(JSON.parse(calls.find((c) => c.path === "/v1/me/playlists")!.body).public).toBe(true)
  })

  it("second send: same playlist, songs replaced, no repeat searches", async () => {
    await send()
    user().feed_artist_ids = null // a new Feed
    db.tables.recommendation_cache = [card(3, [track("5"), track("6", "missing")])]
    calls = []
    expect((await (await send()).json()).playlistUrl).toBe("https://open.spotify.com/playlist/pl1")
    expect(uris(0)).toEqual(["spotify:track:sp-Song 5"])
    expect(calls.map((c) => c.path)).toEqual(["/v1/playlists/pl1/items"])
  })

  it("the same song on two cards goes in once", async () => {
    db.tables.recommendation_cache = [card(1, [track("1", "Duo"), track("2", "Duo")])]
    expect((await (await send()).json()).trackCount).toBe(1)
  })

  it("saves the playlist id before the songs, and reuses it after a failed write", async () => {
    override = (m) => (m === "PUT" ? json({}, 500) : undefined)
    expect((await send()).status).toBe(502)
    expect(user().flipside_playlist_id).toBe("pl1")
    expect((await getPlaylistState(db.client, "u1"))?.url).toBeNull() // still empty: no link yet
    override = () => undefined
    expect((await (await send()).json()).playlistUrl).toMatch(/pl1$/) // and the failure released the cooldown
  })

  it("replaces a playlist that no longer exists", async () => {
    user().flipside_playlist_id = "gone"
    override = (_m, p) => (p.includes("/gone/") ? json({}, 404) : undefined)
    expect((await (await send()).json()).playlistUrl).toMatch(/pl1$/)
  })

  it("a failed timestamp still returns the link", async () => {
    const from = db.client.from
    db.client.from = (t: string) => {
      const q = from(t)
      const update = q.update
      q.update = (p: object) => ("weekly_playlist_updated_at" in p ? { eq: async () => ({ error: { message: "down" } }) } : update(p))
      return q
    }
    expect((await (await send()).json()).playlistUrl).toMatch(/pl1$/)
  })

  it("nothing matched: leaves the old playlist alone", async () => {
    user().flipside_playlist_id = "pl0"
    db.tables.recommendation_cache = [card(1, [track("1", "missing")])]
    expect((await send()).status).toBe(422)
    expect(puts()).toHaveLength(0)
  })

  it("a spent quota is not retried, writes nothing, and keeps the cooldown", async () => {
    user().flipside_playlist_id = "pl0"
    override = (_m, p) => (p === "/v1/search" ? json({ error: { reason: "QUOTA_EXCEEDED" } }, 429, { "retry-after": "1" }) : undefined)
    expect((await send()).status).toBe(503)
    expect(calls).toHaveLength(1)
    expect(puts()).toHaveLength(0)
    vi.stubGlobal("setTimeout", () => { throw new Error("must not wait") })
    expect((await send()).status).toBe(429)
  })

  it("waits out a short rate limit", async () => {
    let n = 0
    override = (m) => (m === "PUT" && n++ === 0 ? json({}, 429, { "retry-after": "0" }) : undefined)
    expect((await send()).status).toBe(200)
  })

  it("a second press while one is running waits and gets the same playlist; that and a later press cost nothing", async () => {
    const [a, b] = await Promise.all([send(), send()])
    expect([a.status, b.status]).toEqual([200, 200])
    expect((await b.json()).playlistUrl).toBe((await a.json()).playlistUrl)
    expect(puts()).toHaveLength(1)
    expect(user().playlist_day_count).toBe(1)
    expect(calls.filter((c) => c.path === "/v1/me/playlists")).toHaveLength(1)
    calls = []
    expect(await (await send()).json()).toMatchObject({ playlistUrl: expect.stringMatching(/pl1$/), updatesLeft: 4 })
    expect(calls).toHaveLength(0)
  })

  it("rating artists changes nothing: same songs, no update offered", async () => {
    await send()
    for (const r of db.tables.recommendation_cache) r.seen_at = new Date().toISOString()
    expect((await getPlaylistState(db.client, "u1"))?.changed).toBe(false)
    user().playlist_artist_ids = [] // force a rebuild of the same Feed
    await send()
    expect(uris(1)).toEqual(uris(0))
  })

  it("holds the Feed's artists in the Feed's order", async () => {
    db.tables.recommendation_cache = Array.from({ length: 39 }, (_, i) => card(i + 1, [track(`${i + 1}`)]))
    const shown = (await new FeedQueue(db.client, "u1").load()).unrated.map((c) => c.id)
    await send()
    expect(uris(0)).toEqual(shown.map((id) => `spotify:track:sp-Song ${id.slice(1)}`))
    expect(shown).toHaveLength(20)
  })

  it("after rating most of the Feed, still sends the Feed on screen, not the reserve", async () => {
    db.tables.recommendation_cache = Array.from({ length: 39 }, (_, i) => card(i + 1, [track(`${i + 1}`)]))
    const shown = (await new FeedQueue(db.client, "u1").load()).ids
    for (const r of db.tables.recommendation_cache.slice(0, 15)) r.seen_at = new Date().toISOString()
    expect((await (await send()).json()).artistIds).toEqual(shown)
    expect(uris(0)).toHaveLength(20)
  })

  it("one search covers an artist's songs; only the missed ones are searched alone", async () => {
    onArtist = ["Song 1", "Song 2", "Song 3"]
    await send()
    // artist 1: one search. artist 2: one for both, then one for each it missed.
    expect(calls.filter((c) => c.path === "/v1/search")).toHaveLength(4)
    expect(uris(0)).toHaveLength(4)
  })

  it("counts artists with no song on Spotify", async () => {
    db.tables.recommendation_cache = [card(1, [track("1")]), card(2, [track("2", "missing")])]
    expect(await (await send()).json()).toMatchObject({ trackCount: 1, missingArtists: 1 })
  })

  it("stops at 5 updates a day and starts again the next", async () => {
    Object.assign(user(), { playlist_day: easternDay(), playlist_day_count: 4 })
    expect(await (await send()).json()).toMatchObject({ updatesLeft: 0 })
    user().playlist_artist_ids = []
    const res = await send()
    expect([res.status, (await res.json()).error]).toEqual([429, "Your playlist has had its 5 updates for today. Try again tomorrow."])
    expect((await getPlaylistState(db.client, "u1"))?.updatesLeft).toBe(0)
    user().playlist_day = "2020-01-01"
    expect(await (await send()).json()).toMatchObject({ updatesLeft: 4 })
  })
})

describe("POST /api/playlist/send, time", () => {
  afterEach(() => vi.useRealTimers())

  it("waits for a Feed that is still filling", async () => {
    user().last_generated_at = new Date().toISOString()
    let waits = 0
    vi.stubGlobal("setTimeout", (f: () => void) => {
      if (++waits === 1) for (let n = 3; n <= 20; n++) db.tables.recommendation_cache.push(card(n, [track(`${n}0`)]))
      queueMicrotask(f)
    })
    expect((await (await send()).json()).artistIds).toHaveLength(20)
  })

  it("an update that ends after midnight counts for the day it was pressed", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-19T03:59:50Z"), toFake: ["Date"] })
    Object.assign(user(), { playlist_day: "2026-12-18", playlist_day_count: 3 })
    override = () => void vi.setSystemTime(new Date("2026-12-19T04:00:10Z"))
    expect((await send()).status).toBe(200)
    expect(user()).toMatchObject({ playlist_day: "2026-12-18", playlist_day_count: 4 })
  })

  it("slow searches give up in time: nothing written, what was found is kept, the next press works", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-19T12:00:00Z"), toFake: ["Date"] })
    override = (_m, path) => void (path === "/v1/search" && vi.setSystemTime(Date.now() + 30_000))
    expect((await send()).status).toBe(502)
    expect(puts()).toHaveLength(0)
    expect(db.tables.spotify_track_matches.length).toBeGreaterThan(0)
    expect(user().playlist_requested_at).toBeNull()
    override = () => undefined
    expect((await send()).status).toBe(200)
  })
})

describe("owner token", () => {
  const grant = () => db.tables.spotify_owner_grant[0]
  it("refreshes an expired access token and stores the rotated refresh token, encrypted", async () => {
    grant().access_expires_at = "2000-01-01T00:00:00.000Z"
    expect((await send()).status).toBe(200)
    expect(grant().refresh_token).toMatch(/^enc:v1:/)
    expect(decryptUsername(grant().refresh_token, "SPOTIFY_GRANT_KEY")).toBe("rotated")
  })
  it("uses the other request's token when it lost the refresh race", async () => {
    grant().access_expires_at = "2000-01-01T00:00:00.000Z"
    override = (_m, p) => {
      if (p !== "/api/token") return
      Object.assign(grant(), { refresh_token: encryptUsername("r1", "SPOTIFY_GRANT_KEY"), access_token: encryptUsername("theirs", "SPOTIFY_GRANT_KEY"), access_expires_at: "2999-01-01T00:00:00.000Z" })
      return json({ error: "invalid_grant" }, 400)
    }
    expect((await send()).status).toBe(200)
  })
  it("refuses a grant for another account, and an expired one", async () => {
    grant().account_id = "someone-else"
    expect((await send()).status).toBe(503)
    Object.assign(grant(), { account_id: "owner", access_token: null })
    override = (_m, p) => (p === "/api/token" ? json({ error: "invalid_grant" }, 400) : undefined)
    expect((await send()).status).toBe(503)
    expect(puts()).toHaveLength(0)
  })
})

describe("weekly job", () => {
  it.each([
    ["2026-12-24T05:00:00Z", "2026-12-24"], // Thursday, midnight Eastern
    ["2026-12-24T03:59:00Z", "2026-12-17"], // still Wednesday evening there
    ["2026-12-30T23:59:00Z", "2026-12-24"],
    ["2027-07-01T04:00:00Z", "2027-07-01"],
  ])("the latest Thursday at %s is %s", (now, want) => {
    expect(latestWeekday(new Date(now), 4).toISOString()).toBe(`${want}T04:00:00.000Z`)
  })

  it("shares the users out over the hours left, and takes everyone on other days", () => {
    const at = (h: number, day = 24) => shareOf(10, new Date(Date.UTC(2026, 11, day, h, 59)), 4, 7)
    expect([at(5), at(6), at(7), at(9), at(5, 25)]).toEqual([4, 5, 10, 10, 10])
  })

  it("updates only opted-in users not yet done this week, with fresh cards first", async () => {
    const base = { fame_level: 2, flipside_playlist_id: null, playlist_requested_at: null }
    db.tables.users = [
      { ...base, id: "out", weekly_playlist_opt_in: false, weekly_playlist_updated_at: null },
      { ...base, id: "done", weekly_playlist_opt_in: true, weekly_playlist_updated_at: new Date().toISOString() },
      { ...base, id: "pressed", weekly_playlist_opt_in: true, weekly_playlist_updated_at: "2020-01-01T00:00:00.000Z", flipside_playlist_id: "plP", feed_artist_ids: ["a1"], playlist_artist_ids: ["a1", "a2"] },
      { ...base, id: "due", weekly_playlist_opt_in: true, weekly_playlist_updated_at: "2020-01-01T00:00:00.000Z" },
    ]
    db.tables.recommendation_cache = []
    const cards = 5
    build.mockImplementation(async ({ userId }) => ({
      finish: async () => { for (let n = 1; n <= cards; n++) db.tables.recommendation_cache.push(card(n, [track(`${n}`)], userId)) },
    }))
    expect(await (await cron()).json()).toEqual({ success: true, due: 1, updated: 1, failed: {} })
    expect(build).toHaveBeenCalledTimes(1)
    expect(db.tables.users.map((u) => u.flipside_playlist_id)).toEqual([null, null, "plP", "pl1"])
    expect(db.tables.users[3].playlist_requested_at).toBeNull() // they can press the button at once
  })

  it("a Feed topped up before the playlist gets its cover colours, like any other build (#349)", async () => {
    Object.assign(user(), { weekly_playlist_opt_in: true, weekly_playlist_updated_at: "2020-01-01T00:00:00.000Z" })
    db.tables.recommendation_cache = []
    db.tables.artists = [1, 2, 3, 4, 5].map((n) => ({ id: `a${n}`, name: `Artist ${n}`, image_url: `https://img/${n}`, artist_color: null }))
    build.mockImplementation(async ({ userId }) => ({
      finish: async () => { for (let n = 1; n <= 5; n++) db.tables.recommendation_cache.push(card(n, [track(`${n}`)], userId)) },
    }))
    expect(await (await cron()).json()).toMatchObject({ due: 1, updated: 1 })
    expect(db.tables.artists.map((a) => a.artist_color)).toEqual(Array(5).fill("#abcdef"))
  })

  it("someone up to date on Thursday is left alone for the week, whatever their Feed does next", async () => {
    Object.assign(user(), { weekly_playlist_opt_in: true, flipside_playlist_id: "plX", weekly_playlist_updated_at: "2020-01-01T00:00:00.000Z", feed_artist_ids: ["a1"], playlist_artist_ids: ["a1"] })
    expect(await (await cron()).json()).toMatchObject({ due: 0, updated: 0 })
    user().feed_artist_ids = null // Regenerate only
    expect(await (await cron()).json()).toMatchObject({ due: 0, updated: 0 })
    expect(puts()).toHaveLength(0)
  })

  it("leaves an existing playlist alone when almost nothing is left on the Feed", async () => {
    Object.assign(user(), { weekly_playlist_opt_in: true, flipside_playlist_id: "plX", weekly_playlist_updated_at: null, playlist_requested_at: null })
    db.tables.recommendation_cache = [card(1, [track("1")])]
    expect(await (await cron()).json()).toMatchObject({ updated: 0, failed: { thin_feed: 1 } })
    expect(calls.some((c) => c.method === "PUT")).toBe(false)
  })

  it("answers 500 when the grant is dead, so the cron log shows it", async () => {
    user().weekly_playlist_opt_in = true
    db.tables.spotify_owner_grant = []
    expect((await cron()).status).toBe(500)
  })
})

describe("Wednesday feed job", () => {
  it("replaces the feed of everyone onboarded who has not generated that day", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-23T23:10:00Z"), toFake: ["Date"] }) // the last run: takes all
    const old = "2026-12-20T00:00:00.000Z"
    const base = { feed_artist_ids: ["a1"], fame_level: 2, onboarding_completed_at: old, lastfm_username: null, last_generated_at: old }
    db.tables.users = [
      { ...base, id: "due" }, { ...base, id: "never", last_generated_at: null }, { ...base, id: "broken" }, { ...base, id: "cutshort" },
      { ...base, id: "active", last_generated_at: "2026-12-23T12:00:00.000Z" },
      { ...base, id: "onboarding", onboarding_completed_at: null },
    ]
    const row = (n: number, user: string, over = {}) => ({ ...card(n, [track("1")], user), created_at: old, ...over })
    db.tables.recommendation_cache = [row(1, "due"), row(2, "due", { seen_at: old }), row(3, "due", { skip_at: old }), row(4, "broken"), row(6, "cutshort"), row(5, "active")]
    db.tables.artists = []
    build.mockImplementation(async ({ userId }) => {
      if (userId === "broken") throw new Error("Last.fm down")
      const made = userId === "cutshort" ? 1 : 5
      const finish = async () => { for (let n = 11; n < 11 + made; n++) db.tables.recommendation_cache.push(row(n, userId, { created_at: new Date().toISOString() })) }
      return { count: 0, finish }
    })
    const run = async () => (await FEED_GET(new Request("https://x/api/cron/weekly-feed", { headers: { authorization: "Bearer s" } }) as never)).json()
    expect(await run()).toEqual({ success: true, due: 4, refreshed: 2, failed: 2 })
    expect(db.tables.users.filter((u) => u.feed_artist_ids === null).map((u) => u.id)).toEqual(expect.arrayContaining(["due", "never"]))
    expect(db.tables.users.find((u) => u.id === "broken")!.feed_artist_ids).toEqual(["a1"])
    expect(db.tables.recommendation_cache.filter((r) => String(r.expires_at) > new Date().toISOString()).map((r) => `${r.user_id}:${r.artist_id}`).sort()).toEqual(
      // Seen and dismissed rows stay; a failed or cut-short build keeps the old feed.
      ["active:a5", "broken:a4", "cutshort:a11", "cutshort:a6", "due:a2", "due:a3", ...[11, 12, 13, 14, 15].flatMap((n) => [`due:a${n}`, `never:a${n}`])].sort(),
    )
    // Only the build that threw is tried again (#285); the one that found too little is done for the week.
    expect(await run()).toEqual({ success: true, due: 1, refreshed: 0, failed: 1 })
    expect(build.mock.calls.at(-1)![0].userId).toBe("broken")
    vi.useRealTimers()
  })
})

describe("Wednesday feed job, background half fails", () => {
  it("a build whose background half throws keeps the old Feed and is tried again, however many rows it wrote", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-23T23:10:00Z"), toFake: ["Date"] })
    const old = "2026-12-20T00:00:00.000Z"
    db.tables.users = [{ id: "half", feed_artist_ids: ["a1"], fame_level: 2, onboarding_completed_at: old, lastfm_username: null, last_generated_at: old }]
    db.tables.recommendation_cache = [{ ...card(1, [track("1")], "half"), created_at: old }]
    db.tables.artists = []
    build.mockImplementation(async ({ userId }) => ({
      count: 0,
      finish: async () => {
        for (let n = 11; n < 16; n++) db.tables.recommendation_cache.push({ ...card(n, [track("1")], userId), created_at: new Date().toISOString() })
        throw new Error("flush failed")
      },
    }))
    const res = await (await FEED_GET(new Request("https://x/api/cron/weekly-feed", { headers: { authorization: "Bearer s" } }) as never)).json()
    expect(res).toEqual({ success: true, due: 1, refreshed: 0, failed: 1 })
    expect(db.tables.users[0].feed_artist_ids).toEqual(["a1"])
    expect(Date.parse(db.tables.users[0].last_generated_at)).toBeLessThan(Date.parse("2026-12-23T04:00:00Z")) // due again
    vi.useRealTimers()
  })
})

it("no strip or panel when not configured, or without migration 0046", async () => {
  expect(await getPlaylistState(db.client, "u1")).toEqual({ url: null, weekly: false, updatedAt: null, changed: true, artistIds: [], updatesLeft: 5 })
  expect(await getPlaylistState(createRouteFakeDb({}, { users: "select" }).client, "u1")).toBeNull()
  vi.stubEnv("FLIPSIDE_SPOTIFY_ACCOUNT_ID", "")
  expect(await getPlaylistState(db.client, "u1")).toBeNull()
})
