/**
 * PlayableCandidates: the decisions of the resolve, gate, rehydrate and confirm steps. Tables are only input here (in-memory
 * Supabase) and iTunes / Last.fm are fake ports; what it writes to `artists` and `artist_tracks_cache` is in
 * playable-candidates.check.ts.
 */
import { describe, it, expect } from "vitest"
import { createFakeSupabase, type Row, type Tables } from "./__fixtures__/fake-supabase"
import { PlayableCandidates, type PlayablePorts } from "./playable-candidates"
import type { Artist, Track } from "@/lib/music-provider/types"

function track(seed: string): Track {
  return {
    id: `it-${seed}`,
    spotifyTrackId: null,
    name: `${seed} — Preview`,
    previewUrl: `https://audio.example.com/${seed}.m4a`,
    durationMs: 30000,
    albumName: "Album",
    albumImageUrl: null,
    source: "itunes",
  }
}

function artistsRow(id: string, name: string): Row {
  return { id, spotify_id: null, name, name_lower: name.toLowerCase(), genres: ["indie"], popularity: 30, image_url: null }
}

/** Fake ports. iTunes: default one playable track; `itunes` overrides per name (null = failure). */
function fakePorts(itunes: Record<string, Track[] | null> = {}) {
  const calls = { lookup: [] as string[], itunes: [] as string[] }
  const ports: PlayablePorts = {
    searchArtists: async (name) => {
      calls.lookup.push(name)
      return [{ id: "", spotifyId: null, name, genres: ["indie"], popularity: 30, imageUrl: null }]
    },
    searchItunes: async (name) => {
      calls.itunes.push(name)
      return name in itunes ? itunes[name] : [track(name)]
    },
  }
  return { ports, calls }
}

function setup(tables: Tables = {}, itunes: Record<string, Track[] | null> = {}) {
  const fake = createFakeSupabase({ artists: [], artist_tracks_cache: [], ...tables })
  const { ports, calls } = fakePorts(itunes)
  return { fake, calls, pipeline: new PlayableCandidates(fake.client, ports) }
}

const BOC = "b0c00000-0000-4000-8000-000000000001"
const POS = "aaaaaaaa-0000-4000-8000-000000000001"
const NEG = "bbbbbbbb-0000-4000-8000-000000000002"
const fresh = () => new Date().toISOString()

/** resolve → confirm → flush, awaited: the whole pipeline in one call. */
async function playable(pipeline: PlayableCandidates, names: string[], target: number, keep?: (artist: Artist) => boolean) {
  const { artists } = await pipeline.resolve(names, { keep })
  const { kept } = await pipeline.confirm([...artists].map(([name, artist]) => ({ name, artist })), target)
  await pipeline.flush()
  return new Map(kept.map((k) => [k.name, k.artist]))
}

describe("PlayableCandidates resolve → confirm → flush", () => {
  it("keys results by the INPUT name even when the roster row is spelled differently (casing-drop regression)", async () => {
    const { pipeline } = setup({ artists: [artistsRow(BOC, "Boards of Canada")] })
    const out = await playable(pipeline, ["Boards Of Canada"], 5)
    // Old code rebuilt the map from a.name ("Boards of Canada") and looked up
    // "Boards Of Canada" → miss → confirmed, persisted, never shown.
    expect(out.get("Boards Of Canada")?.id).toBe(BOC)
    expect(out.has("Boards of Canada")).toBe(false)
  })

  it("a later confirm of the same artist reuses the first lookup", async () => {
    const { pipeline, calls } = setup()
    const { artists } = await pipeline.resolve(["A", "B"])
    const items = [...artists.values()].map((artist) => ({ artist }))
    await pipeline.confirm(items, 2, 1)
    expect((await pipeline.confirm(items, 2)).kept).toHaveLength(2)
    expect(calls.itunes).toEqual(["A", "B"])
  })

  it("rehydrate: cached positive skips iTunes; fresh negative is dropped without iTunes", async () => {
    const { pipeline, calls } = setup({
      artists: [artistsRow(POS, "Warm"), artistsRow(NEG, "Dead")],
      artist_tracks_cache: [
        { artist_id: POS, tracks: [track("cached")], source: "itunes", fetched_at: fresh() },
        { artist_id: NEG, tracks: [], source: "none", fetched_at: fresh() },
      ],
    })
    const out = await playable(pipeline, ["Warm", "Dead"], 5)
    expect(calls.itunes).toEqual([])
    expect(out.get("Warm")?.topTracks?.[0].id).toBe("it-cached")
    expect(out.has("Dead")).toBe(false)
  })

  it("the keep gate runs before confirm: an excluded artist costs no iTunes call", async () => {
    const { pipeline, calls } = setup({ artists: [artistsRow(POS, "Hidden")] })
    const out = await playable(pipeline, ["Hidden", "Shown"], 5, (a: Artist) => a.id !== POS)
    expect([...out.keys()]).toEqual(["Shown"])
    expect(calls.itunes).toEqual(["Shown"])
  })

  it("stops confirming at the target", async () => {
    const { pipeline, calls } = setup()
    const out = await playable(pipeline, ["A", "B", "C", "D"], 2)
    expect(out.size).toBe(2)
    expect(calls.itunes).toHaveLength(2)
  })
})

describe("PlayableCandidates resolve / confirm / flush (Feed tiers)", () => {
  it("resolve reports raw stats pre-gate and rehydrated kept artists keyed by input name", async () => {
    const { pipeline } = setup({
      artists: [artistsRow(POS, "warm one")],
      artist_tracks_cache: [{ artist_id: POS, tracks: [track("w")], source: "itunes", fetched_at: fresh() }],
    })
    const { artists, stats } = await pipeline.resolve(["Warm One", "Gated"], { keep: (a) => a.name !== "Gated" })
    expect(stats.resolved.size).toBe(2)
    expect([...artists.keys()]).toEqual(["Warm One"])
    expect(artists.get("Warm One")?.topTracks).toHaveLength(1)
  })

  it("#175 F-F: an ambiguous name landing on the Spotify row keeps its spotify_id and popularity", async () => {
    const SP = "c0000000-0000-4000-8000-000000000001"
    const fake = createFakeSupabase({
      artists: [
        { ...artistsRow(SP, "Homonym"), spotify_id: "spH", popularity: 70 },
        { ...artistsRow("c0000000-0000-4000-8000-000000000002", "Homonym"), popularity: null },
      ],
      artist_tracks_cache: [],
    })
    const { ports } = fakePorts({ Homonym: [] }) // iTunes: definitive empty
    const pipeline = new PlayableCandidates(fake.client, ports)
    const { artists } = await pipeline.resolve(["Homonym"])
    const a = artists.get("Homonym")!
    expect(a.id).toBe(SP)
    expect(a.spotifyId).toBe("spH")
    expect(a.popularity).toBe(70) // the row's, not Last.fm's 30
  })
})
