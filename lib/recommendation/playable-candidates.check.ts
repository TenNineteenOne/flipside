// The playable-candidates pipeline on the real tables: what it mints into `artists` and writes to `artist_tracks_cache`, and when.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { admin, cleanup, countingClient, newUser, previewTrack } from "@/lib/feed-queue/check-kit"
import { PlayableCandidates, type PlayablePorts } from "./playable-candidates"
import type { Track } from "@/lib/music-provider/types"

afterEach(cleanup)
beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => {}))

/** iTunes answers one playable track by default; `itunes` overrides per key (the name after the tag; null = the lookup failed). */
async function world(itunes: Record<string, Track[] | null> = {}) {
  const u = await newUser()
  const n = (key: string) => `${u.tag}-${key}`
  const asked: string[] = []
  const ports: PlayablePorts = {
    searchArtists: async (name) => [{ id: "", spotifyId: null, name, genres: ["indie"], popularity: 30, imageUrl: null }],
    searchItunes: async (name) => {
      asked.push(name)
      const key = name.slice(u.tag.length + 1)
      return key in itunes ? itunes[key] : [previewTrack(name)]
    },
  }
  const pipeline = new PlayableCandidates(countingClient(), ports)
  const artistRows = async () => (await admin.from("artists").select("id, name").like("name_lower", `${u.tag}-%`)).data ?? []
  const cacheOf = async (...ids: string[]) => (await admin.from("artist_tracks_cache").select("*").in("artist_id", ids)).data ?? []
  return { u, n, pipeline, asked, artistRows, cacheOf }
}

/** resolve, confirm and flush, awaited: the whole pipeline in one call. */
async function playable(pipeline: PlayableCandidates, names: string[], target: number) {
  const { artists } = await pipeline.resolve(names)
  const { kept } = await pipeline.confirm([...artists].map(([name, artist]) => ({ name, artist })), target)
  await pipeline.flush()
  return new Map(kept.map((k) => [k.name, k.artist]))
}

describe("PlayableCandidates writes", () => {
  it("mints fresh names, confirms via iTunes, and stores positives BEFORE returning", async () => {
    const w = await world()
    const out = await playable(w.pipeline, [w.n("New Artist")], 5)
    const a = out.get(w.n("New Artist"))!
    expect(a.topTracks).toHaveLength(1)
    expect(w.asked).toEqual([w.n("New Artist")])
    expect((await w.artistRows()).map((r) => r.name)).toEqual([w.n("New Artist")])
    // Read-after-write (#162): the row is there the moment flush() resolves.
    expect(await w.cacheOf(a.id)).toEqual([expect.objectContaining({ artist_id: a.id, source: "itunes" })])
  })

  it("every confirmed artist's name matches its canonical row (why the collector skips the poison-guard read, #175 E4a)", async () => {
    const w = await world()
    // A name-cache hit in other casing, a fresh mint, and an ambiguous name (two rows -> lookup -> ensure).
    const seed = await admin.from("artists").insert([w.n("Boards of Canada"), w.n("MONO"), w.n("Mono")].map((name) => ({ name, name_lower: name.toLowerCase() }))).select("id")
    expect(seed.error).toBeNull()
    const out = await playable(w.pipeline, [w.n("boards of canada"), w.n("Brand New Name"), w.n("mono")], 5)
    expect(out.size).toBe(3)
    const rows = await w.artistRows()
    for (const a of out.values()) {
      const row = rows.find((r) => r.id === a.id)!
      expect(a.name.toLowerCase().trim()).toBe(String(row.name).toLowerCase().trim())
    }
    expect(await w.cacheOf(...[...out.values()].map((a) => a.id))).toHaveLength(3)
  })

  it("stores a definitive negative; an iTunes failure stores nothing", async () => {
    const w = await world({ Empty: [], Broken: null })
    const out = await playable(w.pipeline, [w.n("Empty"), w.n("Broken")], 5)
    expect(out.size).toBe(0)
    const rows = await w.artistRows()
    const idOf = (key: string) => rows.find((r) => r.name === w.n(key))!.id
    expect(await w.cacheOf(idOf("Empty"), idOf("Broken"))).toEqual([expect.objectContaining({ artist_id: idOf("Empty"), source: "none", tracks: [] })])
  })

  it("confirm collects outcomes but nothing is stored until flush()", async () => {
    const w = await world()
    const { artists } = await w.pipeline.resolve([w.n("X"), w.n("Y")])
    const ids = [...artists.values()].map((a) => a.id)
    const { kept } = await w.pipeline.confirm([...artists.values()].map((artist) => ({ artist })), 5)
    expect(kept).toHaveLength(2)
    expect(await w.cacheOf(...ids)).toHaveLength(0)
    await w.pipeline.flush()
    expect(await w.cacheOf(...ids)).toHaveLength(2)
  })

  it("one doorway per pipeline: the same name across two resolves mints one row", async () => {
    const w = await world()
    const a = await w.pipeline.resolve([w.n("Same")])
    const b = await w.pipeline.resolve([w.n("Same")])
    expect(a.artists.get(w.n("Same"))?.id).toBe(b.artists.get(w.n("Same"))?.id)
    expect(await w.artistRows()).toHaveLength(1)
  })
})
