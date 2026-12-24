/**
 * The Spotify playlist on the real schema: the send route, the owner token, the weekly jobs and the state read.
 * Spotify is the only fake (fetch to *.spotify.com): it finds "Song X" as id "sp-Song X" unless the title has "missing".
 */
import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { admin, call, cleanup, countingClient, kit, newUser, offer, rowsOf, seedRows, type Spec, type U } from "@/lib/feed-queue/check-kit"
import { encryptUsername, decryptUsername, resetKeyCacheForTests } from "@/lib/crypto/username"
import type { Track } from "@/lib/music-provider/types"
import { FeedQueue } from "@/lib/feed-queue"
import { easternDay } from "./limit"
import { getPlaylistState, latestWeekday, WEDNESDAY } from "./state"
import { POST as sendRoute } from "@/app/api/playlist/send/route"
import { GET as weeklyPlaylist } from "@/app/api/cron/weekly-playlist/route"
import { GET as weeklyFeed } from "@/app/api/cron/weekly-feed/route"
import { DELETE as deleteAccount } from "@/app/api/account/route"

// check-setup.ts mocks both for the jobs that only count cards; here the real ones run.
vi.mock("@/lib/spotify/owner", async () => vi.importActual("@/lib/spotify/owner"))
vi.mock("@/lib/playlist/assemble", async () => vi.importActual("@/lib/playlist/assemble"))
// check-setup's @/lib/auth has no signOut, which the account route calls.
vi.mock("@/lib/auth", async () => ({ safeAuth: async () => (await import("@/lib/feed-queue/check-kit")).kit.session(), signOut: async () => ({}) }))

const realFetch = globalThis.fetch
const clientId = `client-${randomUUID().slice(0, 8)}`
const tags: string[] = []

let calls: { method: string; path: string; body: string }[]
let onArtist: string[]
let override: (method: string, path: string, body: string) => Response | undefined | Promise<Response | undefined>
const json = (b: unknown, status = 200, headers = {}) => new Response(JSON.stringify(b), { status, headers })
const puts = () => calls.filter((c) => c.method === "PUT")
const uris = (i: number) => JSON.parse(puts()[i].body).uris as string[]

const grantRow = async () => (await admin.from("spotify_owner_grant").select("*").eq("client_id", clientId).single()).data!
const setGrant = async (patch: Record<string, unknown>) => {
  const { error } = await admin.from("spotify_owner_grant").update(patch).eq("client_id", clientId)
  if (error) throw new Error(error.message)
}
const COLS = "flipside_playlist_id, weekly_playlist_opt_in, weekly_playlist_updated_at, weekly_playlist_checked_at, playlist_requested_at, playlist_artist_ids, playlist_day, playlist_day_count, feed_artist_ids"
const userRow = async (u: U) => (await admin.from("users").select(COLS).eq("id", u.id).single()).data!
const setUser = async (u: U, patch: Record<string, unknown>) => {
  const { error } = await admin.from("users").update(patch).eq("id", u.id)
  if (error) throw new Error(error.message)
}

beforeEach(async () => {
  vi.stubEnv("USERNAME_ENCRYPTION_KEY", "") // the playlist must not depend on it
  vi.stubEnv("SPOTIFY_GRANT_KEY", Buffer.alloc(32, 7).toString("base64"))
  vi.stubEnv("SPOTIFY_CLIENT_ID", clientId)
  vi.stubEnv("FLIPSIDE_SPOTIFY_ACCOUNT_ID", "owner")
  resetKeyCacheForTests()
  vi.spyOn(console, "error").mockImplementation(() => {})
  vi.spyOn(console, "log").mockImplementation(() => {})
  calls = []
  onArtist = []
  override = () => undefined
  let made = 0
  vi.stubGlobal("fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const url = new URL(href)
    if (!url.hostname.endsWith("spotify.com")) return realFetch(input, init) // the database
    const c = { method: init.method ?? "GET", path: url.pathname, body: String(init.body ?? "") }
    calls.push(c)
    const o = await override(c.method, c.path, c.body)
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
  const { error } = await admin.from("spotify_owner_grant").insert({
    client_id: clientId, account_id: "owner", refresh_token: encryptUsername("r0", "SPOTIFY_GRANT_KEY"),
    access_token: encryptUsername("live", "SPOTIFY_GRANT_KEY"), access_expires_at: "2999-01-01T00:00:00.000Z",
  })
  if (error) throw new Error(error.message)
})
afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await cleanup()
  await admin.from("spotify_owner_grant").delete().eq("client_id", clientId)
  for (const tag of tags.splice(0)) await admin.from("spotify_track_matches").delete().like("source_key", `%${tag}%`)
})

/** A preview track whose id is this user's own, so no other run's cached Spotify match applies. */
const song = (u: U, n: string, name = `Song ${n}`, previewUrl: string | null = "https://p/x"): Track => ({
  id: `${u.tag}-${n}`, name, previewUrl, spotifyTrackId: null, durationMs: 1, albumName: "", albumImageUrl: null, source: "itunes",
})
const standard = (u: U): Record<string, Track[]> => ({
  a1: ["1", "2", "3", "4"].map((n) => song(u, n)),
  a2: [song(u, "5"), song(u, "6", "missing"), song(u, "7", "no preview", null)],
})

/** One card per key, best first, holding these songs. */
async function cards(u: U, tracks: Record<string, Track[]>, extra: Partial<Spec> = {}) {
  const keys = Object.keys(tracks)
  await seedRows(u, keys.map((key, i): Spec => ({ key, pop: 1, score: 100 - i, ...extra })))
  await Promise.all(keys.map(async (key) => {
    const { error } = await admin.from("recommendation_cache").update({
      artist_data: { id: u.ids[key], name: `${u.tag}-${key}`, genres: ["indie"], imageUrl: extra.image ?? null, popularity: 1, topTracks: tracks[key] },
    }).eq("user_id", u.id).eq("artist_id", u.ids[key])
    if (error) throw new Error(error.message)
  }))
}
async function player(fields: Record<string, unknown> = {}, tracks?: (u: U) => Record<string, Track[]>) {
  const u = await newUser({ fame_level: 2, ...fields })
  tags.push(u.tag)
  await cards(u, (tracks ?? standard)(u))
  return u
}
const many = (u: U, n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${i + 1}`, [song(u, `${i + 1}`)]]))
const send = () => call(sendRoute, "POST", "/api/playlist/send")
const cron = () => call(weeklyPlaylist, "GET", "/api/cron/weekly-playlist")
const body = (a: { body: unknown }) => a.body as Record<string, unknown>

describe("POST /api/playlist/send", () => {
  it("sends up to 3 previews per card, skips what has no exact match, returns the link, and saves what it did", async () => {
    const u = await player()
    const res = await send()
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ playlistUrl: "https://open.spotify.com/playlist/pl1", trackCount: 4, missingArtists: 0, artistIds: [u.ids.a1, u.ids.a2], updatesLeft: 4 })
    expect(uris(0)).toEqual(["1", "2", "3", "5"].map((n) => `spotify:track:sp-Song ${n}`))
    expect(JSON.parse(calls.find((c) => c.path === "/v1/me/playlists")!.body).public).toBe(true)
    expect(await userRow(u)).toMatchObject({ flipside_playlist_id: "pl1", playlist_artist_ids: [u.ids.a1, u.ids.a2], playlist_day: easternDay(), playlist_day_count: 1, playlist_requested_at: null })
    expect((await userRow(u)).weekly_playlist_updated_at).not.toBeNull()
  })

  it("second send: same playlist, songs replaced, no repeat searches (the matches are saved)", async () => {
    const u = await player()
    await send()
    await admin.from("recommendation_cache").delete().eq("user_id", u.id)
    await setUser(u, { feed_artist_ids: null }) // a new Feed
    await cards(u, { a3: [song(u, "5"), song(u, "6", "missing")] })
    calls = []
    expect(body(await send()).playlistUrl).toBe("https://open.spotify.com/playlist/pl1")
    expect(uris(0)).toEqual(["spotify:track:sp-Song 5"])
    expect(calls.map((c) => c.path)).toEqual(["/v1/playlists/pl1/items"])
    expect((await userRow(u)).playlist_artist_ids).toEqual([u.ids.a3])
  })

  it("the same song on two cards goes in once", async () => {
    await player({}, (x) => ({ a1: [song(x, "1", "Duo"), song(x, "2", "Duo")] }))
    expect(body(await send()).trackCount).toBe(1)
  })

  it("saves the playlist id before the songs, and reuses it after a failed write", async () => {
    const u = await player()
    override = (m) => (m === "PUT" ? json({}, 500) : undefined)
    expect((await send()).status).toBe(502)
    expect((await userRow(u)).flipside_playlist_id).toBe("pl1")
    expect((await getPlaylistState(countingClient(), u.id))?.url).toBeNull() // still empty: no link yet
    override = () => undefined
    expect(body(await send()).playlistUrl).toMatch(/pl1$/) // and the failure released the cooldown
    expect(calls.filter((c) => c.path === "/v1/me/playlists")).toHaveLength(1)
  })

  it("replaces a playlist that no longer exists", async () => {
    const u = await player({ flipside_playlist_id: "gone" })
    override = (_m, p) => (p.includes("/gone/") ? json({}, 404) : undefined)
    expect(body(await send()).playlistUrl).toMatch(/pl1$/)
    expect((await userRow(u)).flipside_playlist_id).toBe("pl1")
  })

  it("a failed timestamp still returns the link, and leaves the playlist unstamped", async () => {
    const u = await player()
    // After the songs go in, the next write to users (the timestamp) fails once.
    override = (m) => {
      if (m !== "PUT") return undefined
      let n = 0
      kit.failing({ table: "users", method: "PATCH", has: () => n++ === 0 })
      return undefined
    }
    expect(body(await send()).playlistUrl).toMatch(/pl1$/)
    expect(await userRow(u)).toMatchObject({ weekly_playlist_updated_at: null, playlist_artist_ids: null })
  })

  it("nothing matched: leaves the old playlist alone", async () => {
    const u = await player({ flipside_playlist_id: "pl0" }, (x) => ({ a1: [song(x, "1", "missing")] }))
    expect((await send()).status).toBe(422)
    expect(puts()).toHaveLength(0)
    expect(await userRow(u)).toMatchObject({ flipside_playlist_id: "pl0", weekly_playlist_updated_at: null, playlist_requested_at: null })
  })

  it("a spent quota is not retried, writes nothing, and keeps the cooldown", async () => {
    const u = await player({ flipside_playlist_id: "pl0" })
    override = (_m, p) => (p === "/v1/search" ? json({ error: { reason: "QUOTA_EXCEEDED" } }, 429, { "retry-after": "1" }) : undefined)
    expect((await send()).status).toBe(503)
    expect(calls).toHaveLength(1)
    expect(puts()).toHaveLength(0)
    // Kept, but dated so nobody waits for it.
    const stamp = (await userRow(u)).playlist_requested_at as string
    expect(Date.now() - Date.parse(stamp)).toBeGreaterThan(180_000)
    const began = Date.now()
    expect((await send()).status).toBe(429)
    expect(Date.now() - began).toBeLessThan(1000) // a press that joins a run waits 1.5 s at a time
  })

  it("waits out a short rate limit", async () => {
    await player()
    let n = 0
    override = (m) => (m === "PUT" && n++ === 0 ? json({}, 429, { "retry-after": "0" }) : undefined)
    expect((await send()).status).toBe(200)
  })

  it("a second press while one is running waits and gets the same playlist; that and a later press cost nothing", async () => {
    const u = await player()
    const [a, b] = await Promise.all([send(), send()])
    expect([a.status, b.status]).toEqual([200, 200])
    expect(body(b).playlistUrl).toBe(body(a).playlistUrl)
    expect(puts()).toHaveLength(1)
    expect((await userRow(u)).playlist_day_count).toBe(1)
    expect(calls.filter((c) => c.path === "/v1/me/playlists")).toHaveLength(1)
    calls = []
    expect((await send()).body).toMatchObject({ playlistUrl: expect.stringMatching(/pl1$/), updatesLeft: 4 })
    expect(calls).toHaveLength(0)
  })

  it("rating artists changes nothing: same songs, no update offered", async () => {
    const u = await player()
    await send()
    await admin.from("recommendation_cache").update({ seen_at: new Date().toISOString() }).eq("user_id", u.id)
    expect((await getPlaylistState(countingClient(), u.id))?.changed).toBe(false)
    await setUser(u, { playlist_artist_ids: [] }) // force a rebuild of the same Feed
    await send()
    expect(uris(1)).toEqual(uris(0))
  })

  it("the state is one read of the users row, and still sees a changed Feed", async () => {
    const u = await player()
    await send()
    const state = async () => {
      kit.clearCounts()
      const s = await getPlaylistState(countingClient(), u.id)
      expect(kit.requests.map((r) => `${r.method} ${r.table}`)).toEqual(["GET users"])
      return s?.changed
    }
    expect(await state()).toBe(false)
    await setUser(u, { playlist_artist_ids: (await userRow(u)).playlist_artist_ids!.slice(1) })
    expect(await state()).toBe(true)
  })

  it("holds the Feed's artists in the Feed's order", async () => {
    const u = await newUser({ fame_level: 2 })
    tags.push(u.tag)
    await cards(u, many(u, 39))
    const shown = (await new FeedQueue(countingClient(), u.id).load()).unrated.map((c) => c.id)
    const n = (id: string) => Object.entries(u.ids).find(([, v]) => v === id)![0].slice(1)
    await send()
    expect(uris(0)).toEqual(shown.map((id) => `spotify:track:sp-Song ${n(id)}`))
    expect(shown).toHaveLength(20)
  })

  it("after rating most of the Feed, still sends the Feed on screen, not the reserve", async () => {
    const u = await newUser({ fame_level: 2 })
    tags.push(u.tag)
    await cards(u, many(u, 39))
    const shown = (await new FeedQueue(countingClient(), u.id).load()).ids
    await admin.from("recommendation_cache").update({ seen_at: new Date().toISOString() }).eq("user_id", u.id).in("artist_id", shown.slice(0, 15))
    expect(body(await send()).artistIds).toEqual(shown)
    expect(uris(0)).toHaveLength(20)
  })

  it("one search covers an artist's songs; only the missed ones are searched alone", async () => {
    await player()
    onArtist = ["Song 1", "Song 2", "Song 3"]
    await send()
    // artist 1: one search. artist 2: one for both, then one for each it missed.
    expect(calls.filter((c) => c.path === "/v1/search")).toHaveLength(4)
    expect(uris(0)).toHaveLength(4)
  })

  it("counts artists with no song on Spotify", async () => {
    await player({}, (x) => ({ a1: [song(x, "1")], a2: [song(x, "2", "missing")] }))
    expect((await send()).body).toMatchObject({ trackCount: 1, missingArtists: 1 })
  })

  it("stops at 5 updates a day and starts again the next", async () => {
    const u = await player()
    await setUser(u, { playlist_day: easternDay(), playlist_day_count: 4 })
    expect((await send()).body).toMatchObject({ updatesLeft: 0 })
    expect((await userRow(u)).playlist_day_count).toBe(5)
    await setUser(u, { playlist_artist_ids: [] })
    const res = await send()
    expect([res.status, body(res).error]).toEqual([429, "Your playlist has had its 5 updates for today. Try again tomorrow."])
    expect((await getPlaylistState(countingClient(), u.id))?.updatesLeft).toBe(0)
    await setUser(u, { playlist_day: "2020-01-01" })
    expect((await send()).body).toMatchObject({ updatesLeft: 4 })
    expect(await userRow(u)).toMatchObject({ playlist_day: easternDay(), playlist_day_count: 1 })
  })

  it("answers 502 when the user row cannot be read, and releases nothing it did not take", async () => {
    const u = await player()
    kit.failing({ table: "users", method: "GET" })
    expect((await send()).status).toBe(502)
    expect(calls).toHaveLength(0)
    expect((await userRow(u)).playlist_requested_at).toBeNull()
  })
})

describe("POST /api/playlist/send, accounts", () => {
  it("answers 401, not 429, to an account that was deleted", async () => {
    const u = await player()
    await admin.from("users").delete().eq("id", u.id)
    const res = await send()
    expect(res.status).toBe(401)
    expect(calls).toHaveLength(0)
  })

  it("deleting the account waits for a running update, so its songs can't land after the clear", async () => {
    const u = await player({ flipside_playlist_id: "pl0" })
    let contents: string[] | null = null // what the playlist holds, set when each PUT finishes
    let del: Promise<unknown> | undefined
    override = async (m, _p, b) => {
      if (m !== "PUT") return undefined
      const list = JSON.parse(b).uris as string[]
      if (list.length > 0) del ??= call(deleteAccount, "DELETE", "/api/account") // the user deletes while the update is still writing
      if (list.length > 0) await new Promise((r) => setTimeout(r, 300))
      contents = list
      return json({ snapshot_id: "x" })
    }
    expect((await send()).status).toBe(200)
    expect((await del)).toMatchObject({ status: 200 })
    expect(contents).toEqual([])
    expect((await admin.from("users").select("id").eq("id", u.id)).data).toEqual([])
  })
})

describe("DELETE /api/account, playlist", () => {
  it("deletes the account even when Spotify is too slow to clear the playlist", async () => {
    const u = await player({ flipside_playlist_id: "pl0" })
    let release!: () => void
    const hung = new Promise<void>((r) => (release = r))
    override = async (m) => (m === "PUT" ? (await hung, json({ snapshot_id: "x" })) : undefined)
    const began = Date.now()
    const res = await call(deleteAccount, "DELETE", "/api/account")
    release()
    expect(res.status).toBe(200)
    expect(Date.now() - began).toBeLessThan(30_000)
    expect((await admin.from("users").select("id").eq("id", u.id)).data).toEqual([])
  }, 45_000)

  it("a failed delete frees the lock and marks the emptied playlist as out of date", async () => {
    const u = await player({ flipside_playlist_id: "pl0", playlist_artist_ids: [randomUUID()] })
    kit.failing({ table: "users", method: "DELETE" })
    expect((await call(deleteAccount, "DELETE", "/api/account")).status).toBe(500)
    expect(await userRow(u)).toMatchObject({ playlist_requested_at: null, playlist_artist_ids: null })
    expect(puts().map((c) => JSON.parse(c.body).uris)).toEqual([[]]) // it was emptied
  })
})

describe("POST /api/playlist/send, time", () => {
  it("waits for a Feed that is still filling", async () => {
    const u = await player({ last_generated_at: new Date().toISOString() })
    // A build adds the rest while the press waits (it looks again every 1.5 s).
    const later = new Promise<void>((done) => setTimeout(() => void seedRows(u, Array.from({ length: 18 }, (_, i): Spec => ({ key: `d${i}`, pop: 1, score: 50 - i }))).then(() => done()), 400))
    const res = await send()
    await later
    expect(body(res).artistIds).toHaveLength(20)
  })

  it("an update that ends after midnight counts for the day it was pressed", async () => {
    const u = await player()
    const midnight = new Date()
    midnight.setUTCHours(4, 0, 0, 0)
    midnight.setUTCDate(midnight.getUTCDate() + 1)
    vi.useFakeTimers({ now: midnight.getTime() - 10_000, toFake: ["Date"] })
    const pressed = easternDay()
    await setUser(u, { playlist_day: pressed, playlist_day_count: 3 })
    override = () => void vi.setSystemTime(midnight.getTime() + 10_000)
    expect((await send()).status).toBe(200)
    expect(await userRow(u)).toMatchObject({ playlist_day: pressed, playlist_day_count: 4 })
  })

  it("slow searches give up in time: nothing written, what was found is kept, the next press works", async () => {
    const u = await player()
    vi.useFakeTimers({ toFake: ["Date"] })
    override = (_m, path) => void (path === "/v1/search" && vi.setSystemTime(Date.now() + 30_000))
    expect((await send()).status).toBe(502)
    expect(puts()).toHaveLength(0)
    expect((await admin.from("spotify_track_matches").select("source_key").like("source_key", `%${u.tag}%`)).data!.length).toBeGreaterThan(0)
    expect((await userRow(u)).playlist_requested_at).toBeNull()
    override = () => undefined
    expect((await send()).status).toBe(200)
  })
})

describe("owner token", () => {
  it("refreshes an expired access token and stores the rotated refresh token, encrypted", async () => {
    await player()
    await setGrant({ access_expires_at: "2000-01-01T00:00:00.000Z" })
    expect((await send()).status).toBe(200)
    const g = await grantRow()
    expect(g.refresh_token).toMatch(/^enc:v1:/)
    expect(decryptUsername(g.refresh_token, "SPOTIFY_GRANT_KEY")).toBe("rotated")
    expect(decryptUsername(g.access_token, "SPOTIFY_GRANT_KEY")).toBe("new-access")
  })

  it("uses the other request's token when it lost the refresh race, and does not overwrite theirs", async () => {
    await player()
    await setGrant({ access_expires_at: "2000-01-01T00:00:00.000Z" })
    override = async (_m, p) => {
      if (p !== "/api/token") return undefined
      await setGrant({ refresh_token: encryptUsername("r1", "SPOTIFY_GRANT_KEY"), access_token: encryptUsername("theirs", "SPOTIFY_GRANT_KEY"), access_expires_at: "2999-01-01T00:00:00.000Z" })
      return json({ error: "invalid_grant" }, 400)
    }
    expect((await send()).status).toBe(200)
    expect(decryptUsername((await grantRow()).refresh_token, "SPOTIFY_GRANT_KEY")).toBe("r1")
  })

  it("refuses a grant for another account, and an expired one", async () => {
    await player()
    await setGrant({ account_id: "someone-else" })
    expect((await send()).status).toBe(503)
    await setGrant({ account_id: "owner", access_token: null })
    override = (_m, p) => (p === "/api/token" ? json({ error: "invalid_grant" }, 400) : undefined)
    expect((await send()).status).toBe(503)
    expect(puts()).toHaveLength(0)
  })

  it("answers 503 when the grant cannot be read", async () => {
    await player()
    kit.failing({ table: "spotify_owner_grant", method: "GET" })
    expect((await send()).status).toBe(503)
  })
})

describe("weekly job", () => {
  const withBuild = async (fields: Record<string, unknown>, n = 8) => {
    const u = await newUser({ fame_level: 2, ...fields })
    tags.push(u.tag)
    await admin.from("seed_artists").insert({ user_id: u.id, name: `${u.tag}-seed` })
    offer(u, "n", n)
    return u
  }

  it("updates only opted-in users not yet done this week, with fresh cards first", async () => {
    const base = { weekly_playlist_opt_in: true, weekly_playlist_updated_at: "2020-01-01T00:00:00.000Z" }
    const out = await newUser({ weekly_playlist_opt_in: false, weekly_playlist_updated_at: null })
    const done = await newUser({ ...base, weekly_playlist_updated_at: new Date().toISOString() })
    const pressed = await newUser({ ...base, flipside_playlist_id: "plP", feed_artist_ids: [randomUUID()], playlist_artist_ids: [randomUUID()] })
    const [a, b] = [randomUUID(), randomUUID()]
    await setUser(pressed, { feed_artist_ids: [a], playlist_artist_ids: [a, b] })
    const due = await withBuild(base)
    for (const u of [out, done, pressed]) tags.push(u.tag)
    expect((await cron()).body).toEqual({ success: true, due: 1, updated: 1, failed: {} })
    expect((await userRow(out)).flipside_playlist_id).toBeNull()
    expect((await userRow(done)).flipside_playlist_id).toBeNull()
    expect(await userRow(pressed)).toMatchObject({ flipside_playlist_id: "plP", playlist_artist_ids: [a, b] })
    expect((await userRow(pressed)).weekly_playlist_checked_at).not.toBeNull() // found up to date: not looked at again this week
    const row = await userRow(due)
    expect(row).toMatchObject({ flipside_playlist_id: "pl1", playlist_requested_at: null }) // they can press the button at once
    expect(row.weekly_playlist_updated_at).not.toBeNull()
    expect(Object.keys(await rowsOf(due)).filter((k) => k.startsWith("n")).length).toBeGreaterThanOrEqual(5) // the Feed was topped up first
  })

  it("a Feed topped up before the playlist is not given cover colours there: the top-up has a clock, the nightly job paints (#349)", async () => {
    const u = await withBuild({ weekly_playlist_opt_in: true, weekly_playlist_updated_at: "2020-01-01T00:00:00.000Z" }, 6)
    await cards(u, { p1: [song(u, "1")], p2: [song(u, "2")], p3: [song(u, "3")] }, { image: "https://img.example.com/x.jpg" })
    expect((await cron()).body).toMatchObject({ due: 1, updated: 1 })
    const { data } = await admin.from("artists").select("artist_color").in("id", ["p1", "p2", "p3"].map((k) => u.ids[k]))
    expect(data!.map((a) => a.artist_color)).toEqual([null, null, null])
  })

  it("someone up to date on Thursday is left alone for the week, whatever their Feed does next", async () => {
    const id = randomUUID()
    const u = await newUser({ weekly_playlist_opt_in: true, flipside_playlist_id: "plX", weekly_playlist_updated_at: "2020-01-01T00:00:00.000Z", feed_artist_ids: [id], playlist_artist_ids: [id] })
    expect((await cron()).body).toMatchObject({ due: 0, updated: 0 })
    await setUser(u, { feed_artist_ids: null }) // Regenerate only
    expect((await cron()).body).toMatchObject({ due: 0, updated: 0 })
    expect(puts()).toHaveLength(0)
    expect((await userRow(u)).weekly_playlist_checked_at).not.toBeNull()
  })

  it("answers 500 when the grant is dead, so the cron log shows it", async () => {
    const u = await newUser({ fame_level: 2, weekly_playlist_opt_in: true })
    tags.push(u.tag)
    await cards(u, many(u, 20))
    await admin.from("spotify_owner_grant").delete().eq("client_id", clientId)
    expect((await cron()).status).toBe(500)
    expect((await userRow(u)).flipside_playlist_id).toBeNull()
  })

  const due = async (): Promise<U> => {
    const u = await newUser({ fame_level: 2, weekly_playlist_opt_in: true, flipside_playlist_id: "pl0", weekly_playlist_updated_at: "2020-01-01T00:00:00.000Z" })
    tags.push(u.tag)
    await cards(u, many(u, 20))
    return u
  }

  it("a failed attempt frees the lock for the button, and keeps the user behind those never tried", async () => {
    const u = await due()
    let n = 0
    override = (m) => (m === "PUT" && n++ === 0 ? json({ error: "down" }, 500) : undefined)
    expect((await cron()).body).toMatchObject({ updated: 0, failed: { failed: 1 } })
    // Dated just past the lock, not cleared: the queue puts the users tried longest ago first.
    const age = Date.now() - Date.parse((await userRow(u)).playlist_requested_at as string)
    expect(age).toBeGreaterThan(10 * 60_000)
    expect(age).toBeLessThan(11 * 60_000)
    expect((await send()).status).toBe(200) // the button is not locked out for 10 minutes
  })

  it("a thin Feed frees the lock the same way", async () => {
    const u = await newUser({ fame_level: 2, weekly_playlist_opt_in: true, flipside_playlist_id: "pl0", weekly_playlist_updated_at: "2020-01-01T00:00:00.000Z" })
    tags.push(u.tag)
    await cards(u, many(u, 1))
    expect((await cron()).body).toMatchObject({ updated: 0, failed: { thin_feed: 1 } })
    const age = Date.now() - Date.parse((await userRow(u)).playlist_requested_at as string)
    expect(age).toBeGreaterThan(10 * 60_000)
    expect((await send()).status).toBe(200)
  })

  it("a spent quota keeps the lock: the button does not hammer Spotify behind it", async () => {
    const u = await due()
    override = (_m, p) => (p === "/v1/search" ? json({ error: { reason: "QUOTA_EXCEEDED" } }, 429, { "retry-after": "1" }) : undefined)
    expect((await cron()).body).toMatchObject({ updated: 0, failed: { busy: 1 } })
    // Kept for the rest of its 10 minutes, but dated so that nobody waits for it.
    const age = Date.now() - Date.parse((await userRow(u)).playlist_requested_at as string)
    expect(age).toBeGreaterThan(180_000)
    expect(age).toBeLessThan(10 * 60_000)
    const began = Date.now()
    expect((await send()).status).toBe(429)
    expect(Date.now() - began).toBeLessThan(2000)
  })

  it("answers 500 when the queue cannot be read", async () => {
    await newUser({ weekly_playlist_opt_in: true })
    kit.failing({ table: "users", method: "GET" })
    expect((await cron()).status).toBe(500)
  })
})

describe("Wednesday feed job", () => {
  it("a build whose background half throws keeps the old Feed and is tried again", async () => {
    const old = new Date(Date.now() - 10 * 86_400_000).toISOString()
    const u = await newUser({ fame_level: 2, last_generated_at: old })
    await seedRows(u, [{ key: "o1", created: -1 }])
    await setUser(u, { feed_artist_ids: [u.ids.o1] })
    await admin.from("seed_artists").insert({ user_id: u.id, name: `${u.tag}-seed` })
    offer(u, "n", 12)
    kit.finishFails = true
    expect((await call(weeklyFeed, "GET", "/api/cron/weekly-feed")).body).toEqual({ success: true, due: 1, refreshed: 0, failed: 1 })
    expect((await userRow(u)).feed_artist_ids).toEqual([u.ids.o1])
    expect((await rowsOf(u)).o1).toMatch(/e:\+30d/) // the old card was not set aside
    const stamp = (await admin.from("users").select("last_generated_at").eq("id", u.id).single()).data!.last_generated_at as string
    expect(Date.parse(stamp)).toBeLessThan(latestWeekday(new Date(), WEDNESDAY).getTime()) // due again
  })
})

describe("the state read", () => {
  it("no strip or panel when not configured, or when the read fails (no migration 0046)", async () => {
    const u = await newUser()
    expect(await getPlaylistState(countingClient(), u.id)).toEqual({ url: null, weekly: false, updatedAt: null, changed: true, artistIds: [], updatesLeft: 5 })
    kit.failing({ table: "users", method: "GET" })
    expect(await getPlaylistState(countingClient(), u.id)).toBeNull()
    kit.fails = []
    vi.stubEnv("FLIPSIDE_SPOTIFY_ACCOUNT_ID", "")
    expect(await getPlaylistState(countingClient(), u.id)).toBeNull()
  })
})
