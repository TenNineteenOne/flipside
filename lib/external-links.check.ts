// "Open in Apple Music" link cache on the real artist_external_links table: what a live lookup stores, and that a failed lookup stores nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { admin, cleanup, countingClient, newUser } from "@/lib/feed-queue/check-kit"

const itunesFetch = vi.hoisted(() => vi.fn())
vi.mock("@/lib/music-provider/itunes", () => ({ itunesFetch: (...a: unknown[]) => itunesFetch(...a), searchTracksByArtist: async () => [] }))

import { linkFor } from "./external-links"

const NOW = Date.parse("2026-10-24T00:00:00.000Z")
const STALE = "2026-08-01T00:00:00.000Z"
const ITUNES_URL = "https://music.apple.com/us/artist/radiohead/657515?uo=4"

const made: string[] = []
afterEach(async () => {
  await admin.from("artist_external_links").delete().in("artist_id", made.splice(0)) // restricts the artist delete
  await cleanup()
})
beforeEach(() => {
  itunesFetch.mockReset()
  vi.spyOn(console, "error").mockImplementation(() => {})
})

/** An artist (named for cleanup), the iTunes answer for it, and what the cache holds. */
async function world(answer: (name: string) => unknown) {
  const u = await newUser()
  const name = `${u.tag}-Radiohead`
  const { data, error } = await admin.from("artists").insert({ name, name_lower: name.toLowerCase() }).select("id").single()
  if (error) throw new Error(error.message)
  const id = data.id as string
  made.push(id)
  itunesFetch.mockImplementation(async () => answer(name))
  // The database answers times in its own zone; compare them as instants.
  const cached = async () =>
    ((await admin.from("artist_external_links").select("artist_id, apple_music_url, updated_at").eq("artist_id", id)).data ?? []).map((r) => ({ ...r, updated_at: new Date(r.updated_at).toISOString() }))
  const link = () => linkFor(countingClient(), id, "apple_music", NOW)
  return { id, name, cached, link, search: `https://music.apple.com/search?term=${encodeURIComponent(name)}` }
}
const hit = (name: string, artistName = name) => ({ ok: true, data: { results: [{ artistId: 657515, artistName, artistLinkUrl: ITUNES_URL }] } })

describe("linkFor stores what it learned", () => {
  it("a stale cache row -> live lookup, the result replaces it", async () => {
    const w = await world(hit)
    await admin.from("artist_external_links").insert({ artist_id: w.id, apple_music_url: null, updated_at: STALE })
    expect(await w.link()).toBe(ITUNES_URL)
    expect(await w.cached()).toEqual([{ artist_id: w.id, apple_music_url: ITUNES_URL, updated_at: new Date(NOW).toISOString() }])
  })

  it("a live miss (name mismatch) -> search URL and a negative cache row", async () => {
    const w = await world((name) => hit(name, `${name} Tribute`))
    expect(await w.link()).toBe(w.search)
    expect(await w.cached()).toEqual([expect.objectContaining({ apple_music_url: null })])
  })

  it("iTunes OK with no results -> search URL and a negative cache row", async () => {
    const w = await world(() => ({ ok: true, data: { resultCount: 0, results: [] } }))
    expect(await w.link()).toBe(w.search)
    expect(await w.cached()).toEqual([expect.objectContaining({ artist_id: w.id, apple_music_url: null })])
  })

  it.each([
    ["http 403", { ok: false, reason: "http", status: 403 }],
    ["network", { ok: false, reason: "network", error: new Error("ECONNRESET") }],
    ["parse", { ok: false, reason: "parse", error: new Error("bad json") }],
  ])("iTunes %s failure -> search URL, nothing cached, an older row untouched (#175 R5)", async (_label, failure) => {
    const w = await world(() => failure)
    const stale = { artist_id: w.id, apple_music_url: "https://music.apple.com/us/artist/old/1", updated_at: STALE }
    await admin.from("artist_external_links").insert(stale)
    expect(await w.link()).toBe(w.search)
    expect(await w.cached()).toEqual([stale])
  })

  it("an iTunes failure for an artist with no row leaves no row at all", async () => {
    const w = await world(() => ({ ok: false, reason: "http", status: 403 }))
    expect(await w.link()).toBe(w.search)
    expect(await w.cached()).toEqual([])
  })
})
