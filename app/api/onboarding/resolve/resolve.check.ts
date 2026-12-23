/** Onboarding resolve on the real `artists` table: a MusicBrainz-path mint uses MB's canonical name, never client text (#175 F9, R6, #284). */
import { randomUUID } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"
import { admin, call, cleanup, newUser } from "@/lib/feed-queue/check-kit"
import { POST } from "./route"

// check-setup fakes MusicBrainz; this route's promise is what it does with MB's answers.
vi.mock("@/lib/artist-identity/musicbrainz", async () => await vi.importActual("@/lib/artist-identity/musicbrainz"))

const realFetch = fetch
const MBID = "a74b1b7f-71a5-4011-9441-d0b5e4122711"
const minted: string[] = []
const spotifyId = () => { const id = randomUUID().replace(/-/g, "").slice(0, 22); minted.push(id); return id }
const mbResponse = (name: string, spotify: string) =>
  new Response(JSON.stringify({ name, relations: [{ url: { resource: `https://open.spotify.com/artist/${spotify}` } }] }))
/** MusicBrainz answers `mb`; the database requests pass through. */
const musicbrainz = (mb: (url: string) => Response) =>
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    return url.includes("musicbrainz") ? mb(url) : realFetch(input, init)
  }))
const resolve = (name: string, mbid: string | null = MBID) => call(POST, "POST", "/api/onboarding/resolve", { name, mbid })
const artistsBySpotify = async () => (await admin.from("artists").select("spotify_id, name, name_lower").in("spotify_id", minted)).data ?? []

afterEach(async () => {
  vi.unstubAllGlobals()
  await admin.from("artists").delete().in("spotify_id", minted) // minted names are folded, so cleanup() can't find them by tag
  minted.length = 0
  await cleanup()
})

describe("mint name", () => {
  it("mints with MB's canonical name when the client name matches it", async () => {
    const u = await newUser()
    const sp = spotifyId()
    musicbrainz(() => mbResponse(`Radiohead ${u.tag}`, sp))
    const res = await resolve(`radiohead ${u.tag}`)
    expect(res.status).toBe(200)
    expect(await artistsBySpotify()).toEqual([{ spotify_id: sp, name: `Radiohead ${u.tag}`, name_lower: `radiohead ${u.tag}` }])
    expect(res.body).toMatchObject({ name: `radiohead ${u.tag}` }) // response body unchanged
  })

  it("404s and mints nothing when the client name doesn't match MB's", async () => {
    const u = await newUser()
    musicbrainz(() => mbResponse(`Radiohead ${u.tag}`, spotifyId()))
    expect(await resolve(`Totally Different Text ${u.tag}`)).toEqual({ status: 404, body: { error: "Could not resolve this artist" } })
    expect(await artistsBySpotify()).toEqual([])
  })

  it.each([
    ["Bjork", "Björk"],
    ["Sigur Ros", "Sigur Rós"],
    ["BTS", "방탄소년단"],
  ])("#175 R6: %s resolves against MB %s and mints MB's name", async (client, mb) => {
    const u = await newUser()
    const sp = spotifyId()
    // The tag keeps the client's name from hitting an existing row; the Hangul MB name stays untagged (it is the script gap that is tested).
    const mbName = /\p{Script=Latin}/u.test(mb) ? `${mb} ${u.tag}` : mb
    musicbrainz(() => mbResponse(mbName, sp))
    expect((await resolve(`${client} ${u.tag}`)).status).toBe(200)
    expect((await artistsBySpotify()).map((a) => a.name)).toEqual([mbName])
  })

  it("#175 R6: an obvious Latin mismatch still 404s", async () => {
    const u = await newUser()
    musicbrainz(() => mbResponse(`Metallica ${u.tag}`, spotifyId()))
    expect((await resolve(`Taylor Swift ${u.tag}`)).status).toBe(404)
    expect(await artistsBySpotify()).toEqual([])
  })

  it("with no Last.fm mbid, finds one by MB name search and resolves", async () => {
    const u = await newUser()
    const sp = spotifyId()
    const mb = `Umphrey’s McGee ${u.tag}` // MB's curly apostrophe vs the client's straight one
    musicbrainz((url) => url.includes("/artist/?query=") ? new Response(JSON.stringify({ artists: [{ id: MBID, name: mb, score: 100 }] })) : mbResponse(mb, sp))
    expect((await resolve(`Umphrey's McGee ${u.tag}`, null)).status).toBe(200)
    expect((await artistsBySpotify()).map((a) => [a.spotify_id, a.name])).toEqual([[sp, mb]])
  })
})

describe("when MusicBrainz fails (#284)", () => {
  it("answers 503, not the 404 of a genuine non-match, and mints nothing", async () => {
    const u = await newUser()
    musicbrainz(() => new Response("busy", { status: 503 }))
    expect((await resolve(`Radiohead ${u.tag}`)).status).toBe(503)
    expect(await artistsBySpotify()).toEqual([])
  })

  it("a name search that fails is 503 too", async () => {
    const u = await newUser()
    musicbrainz(() => new Response("busy", { status: 503 }))
    expect((await resolve(`Radiohead ${u.tag}`, null)).status).toBe(503)
  })
})
