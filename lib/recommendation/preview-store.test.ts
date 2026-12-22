/**
 * PreviewStore — the sole owner of `artist_tracks_cache` (#175 D1): the read paths, with the table as input, on the
 * in-memory fake Supabase. Writes and database errors are in preview-store.check.ts.
 */
import { describe, it, expect, vi, afterEach } from "vitest"
import { createFakeSupabase, type Row } from "./__fixtures__/fake-supabase"
import { PreviewStore } from "./preview-store"
import { IN_CHUNK } from "@/lib/supabase/in-chunk"
import type { Artist, Track } from "@/lib/music-provider/types"

const UUID_A = "aaaaaaaa-0000-4000-8000-000000000001"
const UUID_B = "bbbbbbbb-0000-4000-8000-000000000002"

function track(id: string): Track {
  return {
    id,
    spotifyTrackId: null,
    name: `Track ${id}`,
    previewUrl: `https://audio.example.com/${id}.m4a`,
    durationMs: 30000,
    albumName: "Album",
    albumImageUrl: null,
    source: "itunes",
  }
}

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString()
const HOUR = 60 * 60 * 1000

function cacheRow(artist_id: string, tracks: Track[], fetched_at: string | null = iso(0)): Row {
  return { artist_id, tracks, source: tracks.length ? "itunes" : "none", fetched_at }
}

function cand(id: string, name = `Artist ${id}`): { artist: Artist } {
  return { artist: { id, name, genres: [], imageUrl: null, popularity: 0 } }
}

afterEach(() => vi.restoreAllMocks())

// ── read-for-confirm ─────────────────────────────────────────────────────────
describe("PreviewStore.rehydrate", () => {
  it("positive row → topTracks; fresh negative → knownEmpty; no row → untouched", async () => {
    const fake = createFakeSupabase({
      artist_tracks_cache: [cacheRow(UUID_A, [track("p")]), cacheRow(UUID_B, [])],
    })
    const cands = [cand(UUID_A), cand(UUID_B), cand("cold")]
    await new PreviewStore(fake.client).rehydrate(cands)

    expect(cands[0].artist.topTracks).toHaveLength(1)
    expect(cands[0].artist.knownEmpty).toBeUndefined()
    expect(cands[1].artist.topTracks).toBeUndefined()
    expect(cands[1].artist.knownEmpty).toBe(true)
    expect(cands[2].artist.topTracks).toBeUndefined()
    expect(cands[2].artist.knownEmpty).toBeUndefined()
  })

  it("positives have no TTL: a 30-day-old positive is still reused", async () => {
    const fake = createFakeSupabase({ artist_tracks_cache: [cacheRow(UUID_A, [track("p")], iso(30 * 24 * HOUR))] })
    const cands = [cand(UUID_A)]
    await new PreviewStore(fake.client).rehydrate(cands)
    expect(cands[0].artist.topTracks).toHaveLength(1)
  })

  it("expired negative (25h > 24h TTL) → ignored, artist re-confirms", async () => {
    const fake = createFakeSupabase({ artist_tracks_cache: [cacheRow(UUID_B, [], iso(25 * HOUR))] })
    const cands = [cand(UUID_B)]
    await new PreviewStore(fake.client).rehydrate(cands)
    expect(cands[0].artist.knownEmpty).toBeUndefined()
    expect(cands[0].artist.topTracks).toBeUndefined()
  })

  it("negative with no fetched_at → not honored (unknown age)", async () => {
    const fake = createFakeSupabase({ artist_tracks_cache: [cacheRow(UUID_B, [], null)] })
    const cands = [cand(UUID_B)]
    await new PreviewStore(fake.client).rehydrate(cands)
    expect(cands[0].artist.knownEmpty).toBeUndefined()
    expect(cands[0].artist.topTracks).toBeUndefined()
  })

  it("no-ops on an empty candidate list (no query)", async () => {
    const fake = createFakeSupabase()
    await new PreviewStore(fake.client).rehydrate([])
    expect(fake.queries).toHaveLength(0)
  })

  it("dedupes ids into one artist_tracks_cache read", async () => {
    const fake = createFakeSupabase()
    await new PreviewStore(fake.client).rehydrate([cand("dup"), cand("dup"), cand("other")])
    expect(fake.queries).toEqual([{ table: "artist_tracks_cache", op: "select", in: ["dup", "other"] }])
  })
})

// ── read-for-display ─────────────────────────────────────────────────────────
describe("PreviewStore.readForDisplay", () => {
  it("returns stored tracks per id regardless of age; no row → absent", async () => {
    const fake = createFakeSupabase({
      artist_tracks_cache: [cacheRow(UUID_A, [track("p")], iso(90 * 24 * HOUR)), cacheRow(UUID_B, [])],
    })
    const out = await new PreviewStore(fake.client).readForDisplay([UUID_A, UUID_B, "nope"])
    expect(out.get(UUID_A)).toHaveLength(1)
    expect(out.get(UUID_B)).toEqual([])
    expect(out.has("nope")).toBe(false)
  })

  it("reads a long list in chunks of IN_CHUNK, so no request URL passes the 16 KB limit (#349)", async () => {
    const ids = Array.from({ length: IN_CHUNK * 2 + 1 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`)
    const fake = createFakeSupabase({ artist_tracks_cache: [cacheRow(ids[0], [track("p")]), cacheRow(ids[IN_CHUNK + 5], [track("q")]), cacheRow(ids[IN_CHUNK * 2], [])] })
    const out = await new PreviewStore(fake.client).readForDisplay(ids)
    expect(fake.queries.map((q) => q.in?.length)).toEqual([IN_CHUNK, IN_CHUNK, 1])
    expect([...out.keys()].sort()).toEqual([ids[0], ids[IN_CHUNK + 5], ids[IN_CHUNK * 2]])
  })
})

// ── record outcomes: what lands in the table is checked in preview-store.check.ts ──
describe("PreviewStore.collector", () => {
  it("no-op when nothing collected (no query at all)", async () => {
    const fake = createFakeSupabase()
    await new PreviewStore(fake.client).collector().flush()
    expect(fake.queries).toHaveLength(0)
  })
})
