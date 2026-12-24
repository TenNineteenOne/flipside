/**
 * Integration tests for the For You orchestrator (`buildRecommendations` →
 * `runWithSoftening` → `runPipeline`). Unlike engine.test.ts — which tests the
 * extracted PURE helpers — these drive the whole pipeline end-to-end with an
 * in-memory Supabase and stubbed network boundaries, so they exercise the
 * WIRING: which cache is constructed, resolve → filter → score → confirm
 * ordering, mint identity, and the recommendation_cache writes where the
 * #143/#145/#161-class bugs actually lived.
 *
 * Pipeline-level cases (casing, rehydrate positive/negative, persistence
 * rules, exclusion gate) live in playable-candidates.test.ts with fake ports;
 * this suite covers the For You wiring + scoring/picking end-to-end.
 *
 * Seams used (no production file is modified):
 *   - vi.mock('@/lib/supabase/server')      → in-memory FakeSupabase
 *   - vi.mock('@/lib/lastfm')               → the in-memory fake Last.fm adapter
 *                                             (similar / getInfo / tags; no
 *                                             network, no lastfm_cache table)
 *   - vi.mock('@/lib/music-provider/itunes') → searchTracksByArtist stub
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { createFakeSupabase, type FakeSupabase, type Tables, type Row } from "./__fixtures__/fake-supabase"
import { isValidArtistId } from "@/lib/spotify-ids"
import type { Artist, Track } from "@/lib/music-provider/types"
import { lastfm, type SimilarArtistRef } from "@/lib/lastfm"
import type { FakeLastfm } from "./__fixtures__/fake-lastfm"

// ── Hoisted mock control surface ──────────────────────────────────────────────
const h = vi.hoisted(() => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fake: { client: null as any, tables: {} as Tables },
  /** artist name → iTunes tracks (or null). Default: one playable track. */
  itunes: new Map<string, Track[] | null>(),
  calls: { itunes: [] as string[] },
  /** What Deezer answers: `[]` = no match, null = it failed. */
  deezer: [] as Track[] | null,
  /** Called with the name of every iTunes lookup, before it answers. */
  onItunes: null as ((name: string) => void) | null,
}))

vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: () => h.fake.client,
  createClient: () => h.fake.client,
}))

vi.mock("@/lib/lastfm", async () => ({
  lastfm: (await import("./__fixtures__/fake-lastfm")).createFakeLastfm(),
}))

vi.mock("@/lib/music-provider/itunes", () => ({
  searchTracksByArtist: async (name: string): Promise<Track[] | null> => {
    h.calls.itunes.push(name)
    h.onItunes?.(name)
    return h.itunes.has(name) ? h.itunes.get(name)! : [track(name)]
  },
}))

// Deezer is the preview fallback (#280); keep it off the network. By default it answers "no match", so an
// iTunes [] is a definitive "no preview"; set h.deezer = null to make it fail (#284).
vi.mock("@/lib/music-provider/deezer", () => ({ searchDeezerTracksByArtist: async () => h.deezer }))

const lf = lastfm as FakeLastfm
/** tag → Last.fm tag.gettopartists names (default: none). */
const tagArtists = new Map<string, string[]>()

// Imported AFTER mocks are registered.
import { buildRecommendations } from "./engine"
import { forgetUnansweredPreviews } from "@/lib/music-provider/previews"
import { FeedQueue } from "@/lib/feed-queue"

// ── Fixtures ──────────────────────────────────────────────────────────────────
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

function artistsRow(id: string, name: string, opts: Partial<Row> = {}): Row {
  return {
    id,
    spotify_id: null,
    name,
    name_lower: name.toLowerCase(),
    genres: ["indie"],
    popularity: 30,
    image_url: null,
    ...opts,
  }
}

function similarRefs(names: string[]): SimilarArtistRef[] {
  // Descending match so tail-first round-robin still has a stable ordering.
  return names.map((name, i) => ({ name, match: 1 - i * 0.01 }))
}

/** Build the fake DB + assign it to the hoisted control surface. */
function seed(tables: Tables): void {
  h.fake = createFakeSupabase({
    users: [{ id: "u1", selected_genres: [] }],
    seed_artists: [],
    feedback: [],
    listened_artists: [],
    artists: [],
    recommendation_cache: [],
    artist_tracks_cache: [],
    ...tables,
  })
}

function baseInput() {
  return {
    userId: "u1", 
    playThreshold: 5,
    popularityCurve: 0.95,
  }
}

function cacheRows(): Row[] {
  return h.fake.tables.recommendation_cache ?? []
}

/** What the Feed shows after a build. */
const feedCards = async () => (await new FeedQueue(h.fake.client, "u1").load()).unrated

beforeEach(() => {
  lf.reset()
  lf.tags = (tag) => tagArtists.get(tag) ?? []
  tagArtists.clear()
  h.itunes.clear()
  h.calls.itunes = []
  h.deezer = []
  h.onItunes = null
  forgetUnansweredPreviews()
})

afterEach(() => {
  vi.unstubAllEnvs()
  // Restore any vi.spyOn (e.g. the cold-start test's similarArtists spy,
  // the run-2 test's Math.random spy) so it can't leak into a later test's
  // module mocks.
  vi.restoreAllMocks()
})

// ── 1. Happy path: seeds → fan-out → resolve(miss→mint) → confirm → write ────
describe("buildRecommendations — happy path", () => {
  it("resolves fresh names, mints uuid identities, and writes confirmed rows", async () => {
    const similarNames = Array.from({ length: 8 }, (_, i) => `Sim${i}`)
    seed({
      seed_artists: [
        { user_id: "u1", name: "SeedA" },
        { user_id: "u1", name: "SeedB" },
        { user_id: "u1", name: "SeedC" },
      ],
    })
    for (const s of ["SeedA", "SeedB", "SeedC"]) {
      lf.similars.set(s, similarRefs(similarNames.map((n) => `${s}-${n}`)))
    }

    const result = await buildRecommendations(baseInput())
    // Tier 1 writes FIRST_BATCH_TARGET (5); drain the background pass for the rest.
    expect(result.count).toBeGreaterThan(0)
    await result.finish()

    const rows = cacheRows()
    expect(rows.length).toBeGreaterThanOrEqual(8)

    // #161 bug class: every written artist_id is a real minted uuid identity —
    // never an empty string, never a placeholder.
    for (const row of rows) {
      expect(row.artist_id).toBeTruthy()
      expect(row.artist_id).not.toBe("")
      expect(isValidArtistId(row.artist_id)).toBe(true)
      expect(row.artist_data?.name).toBeTruthy()
      // Confirmed-playable guarantee: written artists carry ≥1 preview track.
      expect(row.artist_data?.topTracks?.length ?? 0).toBeGreaterThan(0)
      expect(row.user_id).toBe("u1")
    }

    // Each unique resolved name minted exactly ONE artists row (no #161 dup pile).
    const byNameLower = new Map<string, number>()
    for (const a of h.fake.tables.artists) {
      byNameLower.set(a.name_lower, (byNameLower.get(a.name_lower) ?? 0) + 1)
    }
    for (const [, count] of byNameLower) expect(count).toBe(1)
  })
})

// ── 2. Warm name-cache: cached names skip live resolve, writes don't clobber ──
describe("buildRecommendations — warm name cache", () => {
  it("serves cached names without a live resolve and preserves richer metadata", async () => {
    const warmNames = ["Warm0", "Warm1", "Warm2", "Warm3"]
    // Pre-seed canonical artists rows (single row per name_lower → cache HIT),
    // each with RICH metadata that a sparse resolve must not blank out.
    const warmRows = warmNames.map((n, i) =>
      artistsRow(`0000000${i}-0000-4000-8000-00000000000${i}`, n, {
        genres: ["richgenre"],
        popularity: 42,
      }),
    )
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }], artists: warmRows })
    lf.similars.set("SeedA", similarRefs(warmNames))

    await buildRecommendations(baseInput())

    // No live enrichment (== searchArtists) fired for any warm/cached name.
    for (const n of warmNames) {
      expect(lf.calls.enrich).not.toContain(n)
    }

    // Fill-only write policy: the pre-seeded rich metadata survived the run —
    // the confirm write-back never clobbered genres/popularity down.
    for (const r of h.fake.tables.artists) {
      expect(r.genres).toEqual(["richgenre"])
      expect(r.popularity).toBe(42)
    }
  })
})

// ── 3. Ambiguous name: two rows share name_lower → treated as a miss ──────────
describe("buildRecommendations — ambiguous cached name (doorway rule)", () => {
  it("resolves an ambiguous name fresh instead of guessing a cached row", async () => {
    // Two artists rows share name_lower "ambig" → batchRead omits it (miss).
    seed({
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
      artists: [
        artistsRow("aaaaaaaa-0000-4000-8000-000000000001", "Ambig"),
        artistsRow("bbbbbbbb-0000-4000-8000-000000000002", "Ambig"),
      ],
    })
    lf.similars.set("SeedA", similarRefs(["Ambig"]))

    await buildRecommendations(baseInput())

    // Doorway rule: the ambiguous name was resolved fresh (enrichment fired for
    // it) rather than silently served from one of the two duplicate rows.
    expect(lf.calls.enrich).toContain("Ambig")
  })
})

// ── 4. Listened / thumbs-down artists never surface in output ─────────────────
describe("buildRecommendations — listened + feedback filtering", () => {
  it("excludes over-threshold listened and thumbs-down artists from the feed", async () => {
    const listenedId = "cccccccc-0000-4000-8000-000000000001"
    const downId = "dddddddd-0000-4000-8000-000000000002"
    // Pre-seed so these two names are deterministic cache hits with known ids.
    seed({
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
      artists: [
        artistsRow(listenedId, "ListenedHeavy"),
        artistsRow(downId, "Disliked"),
        artistsRow("eeeeeeee-0000-4000-8000-000000000003", "Keeper"),
      ],
      listened_artists: [
        // play_count 999 > threshold 5 → filtered by artist_id.
        { user_id: "u1", artist_id: listenedId, lastfm_artist_name: "ListenedHeavy", play_count: 999 },
      ],
      feedback: [
        { user_id: "u1", artist_id: downId, signal: "thumbs_down", deleted_at: null },
      ],
    })
    lf.similars.set("SeedA", similarRefs(["ListenedHeavy", "Disliked", "Keeper"]))

    const result = await buildRecommendations(baseInput())
    await result.finish()

    const writtenIds = new Set(cacheRows().map((r) => r.artist_id))
    expect(writtenIds.has(listenedId)).toBe(false)
    expect(writtenIds.has(downId)).toBe(false)
    // Sanity: the un-filtered "Keeper" DID make it through.
    expect(writtenIds.has("eeeeeeee-0000-4000-8000-000000000003")).toBe(true)
  })
})

// ── 4a. "Less like this": similar artists rank lower (#247) ──────────────────
describe("buildRecommendations — similar to a passed artist", () => {
  const passedId = "dddddddd-0000-4000-8000-000000000001"
  /** The share of the Feed's best 20 that resembles the passed artist. */
  async function similarInTop20(deleted_at: string | null) {
    lf.reset()
    const near = Array.from({ length: 15 }, (_, i) => `Near${i}`)
    const other = Array.from({ length: 21 }, (_, i) => `Other${i}`)
    seed({
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
      artists: [artistsRow(passedId, "Passed")],
      feedback: [{ id: "f1", user_id: "u1", artist_id: passedId, signal: "thumbs_down", deleted_at }],
      recommendation_cache: [{ id: "r1", user_id: "u1", artist_id: passedId, seen_at: new Date().toISOString(), skip_at: null }],
    })
    // Own genres, so neither the diversity picks nor the 25% cap decide.
    for (const n of [...near, ...other]) lf.enrichment.set(n.toLowerCase(), { genres: [n], popularity: n.startsWith("Near") ? 29 : 30 })
    lf.similars.set("SeedA", similarRefs([...near, ...other]))
    lf.similars.set("Passed", similarRefs(near))
    await (await buildRecommendations(baseInput())).finish()
    const cards = await feedCards()
    expect(cards).toHaveLength(20)
    return cards.filter((c) => c.name.startsWith("Near")).length
  }

  it("shows fewer of them, and as many as before once the pass is undone", async () => {
    expect(await similarInTop20(new Date().toISOString())).toBe(15)
    expect(await similarInTop20(null)).toBe(0)
  })

  it("prefers other artists for the 'outside your usual' picks too", async () => {
    seed({
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
      artists: [artistsRow(passedId, "Passed")],
      feedback: [{ id: "f1", user_id: "u1", artist_id: passedId, signal: "thumbs_down", deleted_at: null }],
      recommendation_cache: [{ id: "r1", user_id: "u1", artist_id: passedId, seen_at: new Date().toISOString(), skip_at: null }],
    })
    // The far pool takes a tag's artists from the 10th on. The rest are the tag's own, so there are always ten others to pick.
    const near = Array.from({ length: 5 }, (_, i) => `Near${i}`)
    lf.tags = (tag) => Array.from({ length: 40 }, (_, i) => near[i - 10] ?? `${tag}-far${i}`)
    lf.similars.set("SeedA", similarRefs(Array.from({ length: 30 }, (_, i) => `Cand${i}`)))
    lf.similars.set("Passed", similarRefs(near))
    await (await buildRecommendations(baseInput())).finish()
    const picks = cacheRows().filter((r) => r.source === "far_pool").map((r) => r.artist_data.name)
    expect(picks).toHaveLength(10)
    expect(picks.filter((n) => near.includes(n))).toEqual([])
  })

  it("still fills the Feed with them when nothing else is available", async () => {
    seed({
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
      artists: [artistsRow(passedId, "Passed")],
      feedback: [{ id: "f1", user_id: "u1", artist_id: passedId, signal: "thumbs_down", deleted_at: null }],
      recommendation_cache: [{ id: "r1", user_id: "u1", artist_id: passedId, seen_at: new Date().toISOString(), skip_at: null }],
    })
    lf.similars.set("SeedA", similarRefs(["Near0", "Near1", "Near2"]))
    lf.similars.set("Passed", similarRefs(["Near0", "Near1", "Near2"]))
    await (await buildRecommendations(baseInput())).finish()
    expect(await feedCards()).toHaveLength(3)
  })
})

// ── 4b. Cooldown / dismissed applied BEFORE confirm (#175 D3) ────────────────
describe("buildRecommendations — cooldown excluded before confirm", () => {
  it("never spends an iTunes call on a seen-in-7-days or dismissed artist", async () => {
    const seenId = "f0000000-0000-4000-8000-000000000001"
    const skipId = "f0000000-0000-4000-8000-000000000002"
    seed({
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
      artists: [artistsRow(seenId, "SeenRecently"), artistsRow(skipId, "Dismissed")],
      recommendation_cache: [
        { user_id: "u1", artist_id: seenId, seen_at: new Date().toISOString(), skip_at: null },
        { user_id: "u1", artist_id: skipId, seen_at: null, skip_at: new Date().toISOString() },
      ],
    })
    lf.similars.set("SeedA", similarRefs(["SeenRecently", "Dismissed", "Fresh0", "Fresh1"]))

    const result = await buildRecommendations(baseInput())
    await result.finish()

    expect(h.calls.itunes).not.toContain("SeenRecently")
    expect(h.calls.itunes).not.toContain("Dismissed")
    const written = cacheRows().filter((r) => r.artist_data).map((r) => r.artist_data.name)
    expect(written.sort()).toEqual(["Fresh0", "Fresh1"])
  })
})

// ── 5. Degraded resolver: unresolved names drop out without throwing ──────────
describe("buildRecommendations — degraded resolver", () => {
  it("degrades to fewer artists when names fail to resolve (no throw)", async () => {
    const names = Array.from({ length: 6 }, (_, i) => `Cand${i}`)
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    lf.similars.set("SeedA", similarRefs(names))
    // Half the names come back as genuine "not found" (null enrichment) — the
    // resolve layer skips them and the pipeline continues rather than throwing.
    lf.enrichment.set("cand0", null)
    lf.enrichment.set("cand1", null)
    lf.enrichment.set("cand2", null)

    const result = await buildRecommendations(baseInput())
    await result.finish()

    const writtenNames = new Set(cacheRows().map((r) => r.artist_data?.name))
    // The three not-found names never resolved → never written.
    expect(writtenNames.has("Cand0")).toBe(false)
    expect(writtenNames.has("Cand1")).toBe(false)
    expect(writtenNames.has("Cand2")).toBe(false)
    // The three resolvable ones did.
    expect(cacheRows().length).toBe(3)
  })
})

// ── 6. Cold start: no seeds → curated fallback still writes a feed ────────────
describe("buildRecommendations — cold start", () => {
  it("falls back to curated cold-start seeds when the user has no seeds", async () => {
    seed({}) // no seed_artists, no genres, no likes
    // Whatever cold-start seeds are chosen, give them all similars so the
    // fallback path produces a non-empty pool.
    vi.spyOn(lf, "similarArtists").mockImplementation(async (seedName: string) => {
      lf.calls.similar.push(seedName)
      return similarRefs([`${seedName}-x`, `${seedName}-y`, `${seedName}-z`])
    })

    const result = await buildRecommendations(baseInput())
    await result.finish()

    expect(lf.calls.similar.length).toBeGreaterThan(0) // cold-start seeds fanned out
    expect(cacheRows().length).toBeGreaterThan(0)
    for (const row of cacheRows()) {
      expect(isValidArtistId(row.artist_id)).toBe(true)
    }
  })

  it("Last.fm answering nothing even for the curated seeds is reported as an outage", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    vi.spyOn(console, "error").mockImplementation(() => {})
    const result = await buildRecommendations(baseInput())
    expect(result).toMatchObject({ count: 0, sourceDown: true, pending: false })
  })

  it("getSimilar failing for the user's seeds still falls back to cold start, which builds a Feed (#349)", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    vi.spyOn(console, "error").mockImplementation(() => {})
    // The curated seeds answer (from lastfm_cache during an outage); the user's own seed fails every time.
    vi.spyOn(lf, "similarArtists").mockImplementation(async (name: string) => {
      lf.calls.similar.push(name)
      if (name === "SeedA") throw new Error("lastfm getSimilar 500")
      return name.includes("-") ? [] : similarRefs([`${name}-x`, `${name}-y`])
    })
    const result = await buildRecommendations(baseInput())
    await result.finish()
    expect(result.sourceDown).toBeFalsy()
    expect(cacheRows().every((r) => r.source.startsWith("soften_cold_start"))).toBe(true)
    expect(cacheRows().length).toBeGreaterThan(0)
  })

  it("every genre tag failing, with nothing else to start from, is an outage and not a generic cold-start Feed over a queue they have (#352, #349)", async () => {
    seed({ users: [{ id: "u1", selected_genres: ["indie-rock", "jazz"] }] })
    vi.spyOn(console, "error").mockImplementation(() => {})
    lf.tags = () => { throw new Error("lastfm tag 500") }
    vi.spyOn(lf, "similarArtists").mockImplementation(async (name: string) => similarRefs([`${name}-x`, `${name}-y`])) // cold start would build
    const result = await buildRecommendations({ ...baseInput(), keepQueue: true })
    expect(result).toMatchObject({ count: 0, sourceDown: true, pending: false })
    expect(cacheRows()).toHaveLength(0)
  })

  it("the same outage for someone with nothing queued still builds the cold-start Feed (#349)", async () => {
    seed({ users: [{ id: "u1", selected_genres: ["indie-rock", "jazz"] }] })
    vi.spyOn(console, "error").mockImplementation(() => {})
    lf.tags = () => { throw new Error("lastfm tag 500") }
    vi.spyOn(lf, "similarArtists").mockImplementation(async (name: string) => similarRefs([`${name}-x`, `${name}-y`]))
    const result = await buildRecommendations(baseInput())
    await result.finish()
    expect(result.sourceDown).toBeFalsy()
    expect(cacheRows().length).toBeGreaterThan(0)
  })

  it("the user's own seeds failing during an outage does not swap an existing queue for the cold-start Feed (#349)", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(lf, "similarArtists").mockImplementation(async (name: string) => {
      if (name === "SeedA") throw new Error("lastfm getSimilar 500")
      return similarRefs([`${name}-x`, `${name}-y`])
    })
    const result = await buildRecommendations({ ...baseInput(), keepQueue: true })
    expect(result).toMatchObject({ count: 0, sourceDown: true })
    expect(cacheRows()).toHaveLength(0)
  })

  it("one failed getSimilar among starting artists whose names were all found (and known) is not an outage: a queue to keep stays, and without one the cold start runs", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }, { user_id: "u1", name: "SeedB" }] })
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(lf, "similarArtists").mockImplementation(async (name: string) => {
      if (name === "SeedA") throw new Error("lastfm getSimilar 500")
      if (name === "SeedB") return similarRefs(["SeedA"]) // a pick: known, so kept out
      return name.includes("-") ? [] : similarRefs([`${name}-x`, `${name}-y`])
    })
    const kept = await buildRecommendations({ ...baseInput(), keepQueue: true, cardsWaiting: true })
    await kept.finish()
    expect(kept).toMatchObject({ count: 0, sourceDown: false, pending: false, kept: true })
    expect(cacheRows()).toHaveLength(0)
    // A queue of only rated cards has nothing to keep unchanged: the cold start runs.
    const rated = await buildRecommendations({ ...baseInput(), keepQueue: true, cardsWaiting: false })
    await rated.finish()
    expect(rated.kept).toBeFalsy()
    expect(cacheRows().every((r) => r.source.startsWith("soften_cold_start"))).toBe(true)
    expect(cacheRows().length).toBeGreaterThan(0)
    const result = await buildRecommendations(baseInput())
    await result.finish()
    expect(result.sourceDown).toBeFalsy()
    expect(cacheRows().every((r) => r.source.startsWith("soften_cold_start"))).toBe(true)
    expect(cacheRows().length).toBeGreaterThan(0)
  })

  it("getSimilar failing for every seed, cold start included, is an outage (#349)", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    vi.spyOn(console, "error").mockImplementation(() => {})
    lf.similarThrows = true
    const result = await buildRecommendations(baseInput())
    expect(result).toMatchObject({ count: 0, sourceDown: true, pending: false })
    expect(lf.calls.similar.filter((n) => n === "SeedA")).toHaveLength(2) // asked again once; every seed failed, so no run repeats them
    expect(lf.calls.similar.some((n) => n !== "SeedA")).toBe(true) // the cold-start seeds were tried
  })

  it("a starting artist whose getSimilar fails once is asked again (#349)", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    vi.spyOn(console, "error").mockImplementation(() => {})
    lf.similars.set("SeedA", similarRefs(["SeedA-x", "SeedA-y", "SeedA-z"]))
    const answer = lf.similarArtists
    vi.spyOn(lf, "similarArtists").mockRejectedValueOnce(new Error("lastfm getSimilar 500")).mockImplementation(answer)
    const result = await buildRecommendations(baseInput())
    await result.finish()
    expect(cacheRows().map((r) => r.artist_data.name).sort()).toEqual(["SeedA-x", "SeedA-y", "SeedA-z"])
  })
})

// ── 7. #162: persist confirmed previews to artist_tracks_cache ────────────────
function tracksCacheRows(): Row[] {
  return h.fake.tables.artist_tracks_cache ?? []
}

describe("buildRecommendations — persist confirms (#162)", () => {
  it("finish() writes positive rows with source + fetched_at", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    lf.similars.set("SeedA", similarRefs(Array.from({ length: 6 }, (_, i) => `Pos${i}`)))

    const result = await buildRecommendations(baseInput())
    await result.finish()

    const rows = tracksCacheRows()
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      expect(isValidArtistId(row.artist_id)).toBe(true)
      expect(row.source).toBe("itunes")
      expect(row.tracks.length).toBeGreaterThan(0)
      expect(typeof row.fetched_at).toBe("string")
    }
  })

  it("run 2 makes ZERO iTunes calls for artists confirmed + persisted in run 1", async () => {
    // Pin shuffle nondeterminism so both runs resolve the same candidate set.
    const rand = vi.spyOn(Math, "random").mockReturnValue(0.42)
    const names = Array.from({ length: 10 }, (_, i) => `Warm${i}`)
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    lf.similars.set("SeedA", similarRefs(names))

    // Run 1 (cold): confirms via iTunes, persists positives to artist_tracks_cache.
    const r1 = await buildRecommendations(baseInput())
    await r1.finish()
    expect(h.calls.itunes.length).toBeGreaterThan(0)
    expect(tracksCacheRows().length).toBeGreaterThan(0)

    // Run 2 (warm): rehydrate short-circuits every confirm — no iTunes at all.
    h.calls.itunes = []
    const r2 = await buildRecommendations(baseInput())
    await r2.finish()
    expect(h.calls.itunes).toEqual([])

    rand.mockRestore()
  })
})

// ── 8. #175 D2: adjacent-bleed picks go through rehydrate ─────────────────────
describe("buildRecommendations — adjacent bleed is rehydrated (#175 D2)", () => {
  it("a bleed pick with a cached preview is written without an iTunes call", async () => {
    const bleedId = "b1eed000-0000-4000-8000-000000000001"
    seed({
      users: [{ id: "u1", selected_genres: ["indie-rock"] }],
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
      artists: [artistsRow(bleedId, "BleedArtist")],
      artist_tracks_cache: [
        { artist_id: bleedId, tracks: [track("cached-bleed")], source: "itunes", fetched_at: new Date().toISOString() },
      ],
    })
    lf.similars.set("SeedA", similarRefs(Array.from({ length: 10 }, (_, i) => `Base${i}`)))
    // Every adjacent tag of indie-rock yields the bleed artist; the user's own
    // genre (used for genre seeds) yields nothing.
    const { adjacentGenres } = await import("@/lib/genre/adjacency")
    for (const tag of adjacentGenres("indie-rock", "close")) tagArtists.set(tag, ["BleedArtist"])
    // Pin the far pool's seed: its random leaves land on one of these tags ~1 run in 50, and
    // the far pool, read first, then claims BleedArtist as `far_pool`.
    vi.spyOn(Math, "random").mockReturnValue(0.42)

    const result = await buildRecommendations(baseInput())
    await result.finish()

    const bleedRow = cacheRows().find((r) => r.artist_id === bleedId)
    expect(bleedRow?.source).toBe("adjacent_bleed")
    expect(bleedRow?.artist_data.topTracks[0].id).toBe("it-cached-bleed")
    // Old code handed bleed picks `topTracks: []` (never rehydrated) → iTunes.
    expect(h.calls.itunes).not.toContain("BleedArtist")
  })
})

// ── #205: Wander farther far pool goes through the same pipeline ────────────
describe("buildRecommendations — far pool (Wander farther, #205)", () => {
  it("writes far picks with why.outsideUsual; a thumbs-down far artist never lands", async () => {
    const downId = "fa400000-0000-4000-8000-000000000001"
    seed({
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
      artists: [artistsRow(downId, "FarDisliked")],
      feedback: [{ user_id: "u1", artist_id: downId, signal: "thumbs_down", deleted_at: null }],
    })
    lf.similars.set("SeedA", similarRefs(Array.from({ length: 10 }, (_, i) => `Base${i}`)))
    // Every tag: a 10-name mainstream head (skipped), then the far candidates.
    const head = Array.from({ length: 10 }, (_, i) => `Head${i}`)
    lf.tags = (tag) => [...head, "FarDisliked", `Far-${tag}`]

    const result = await buildRecommendations(baseInput())
    await result.finish()

    const far = cacheRows().filter((r) => r.source === "far_pool")
    expect(far.length).toBeGreaterThan(0)
    for (const r of far) {
      expect(typeof r.why.outsideUsual).toBe("string")
      expect(r.artist_data.name.startsWith("Far-")).toBe(true)
    }
    expect(cacheRows().some((r) => r.artist_id === downId)).toBe(false)
    expect(cacheRows().some((r) => String(r.artist_data.name).startsWith("Head"))).toBe(false)
    expect(result.metrics.farMs).toBeTypeOf("number")
  })
})

describe("buildRecommendations — artists without a preview (#302)", () => {
  const outsideRows = () => cacheRows().filter((r) => r.source === "far_pool" || r.source === "adjacent_bleed")
  const farTags = (names: (tag: string) => string[]) => { lf.tags = (tag) => names(tag) }
  const similarOnly = (n: number, dead = 0) => {
    const base = Array.from({ length: n }, (_, i) => `Base${i}`)
    lf.similars.set("SeedA", similarRefs(base))
    for (const name of base.slice(0, dead)) h.itunes.set(name, [])
  }
  const asked = (prefix: string) => h.calls.itunes.filter((n) => n.startsWith(prefix)).length
  const build = async (o: object = {}) => void (await (await buildRecommendations({ ...baseInput(), ...o })).finish())

  beforeEach(() => {
    vi.spyOn(Math, "random").mockReturnValue(0.42) // keeps the far pool's tags the same in every build
  })

  /** A far pool of `names` read from the tag's 11th artist on, as the far pool does. */
  const farList = (names: string[]) => farTags(() => [...Array.from({ length: 10 }, (_, i) => `Head${i}`), ...names])
  const setUp = (names: string[], popularity: number, genre = "indie") => {
    for (const n of names) lf.enrichment.set(n.toLowerCase(), { genres: [genre], popularity })
  }

  it("keeps trying the far artists that got no place until the Feed has 20, never past the 10 slots", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    similarOnly(14, 4) // 10 base artists can play
    const dead = ["FarDead0", "FarDead1", "FarDead2", "FarDead3"]
    const alive = Array.from({ length: 10 }, (_, i) => `FarAlive${i}`)
    for (const n of dead) h.itunes.set(n, [])
    setUp(dead, 5) // the most obscure take the 10 slots: 4 dead, 6 alive, 4 alive left over
    setUp(alive, 10)
    farList([...dead, ...alive])

    await build()

    const rows = cacheRows()
    expect(rows).toHaveLength(20)
    expect(new Set(rows.map((r) => r.artist_id)).size).toBe(20)
    expect(outsideRows()).toHaveLength(10)
    // The 4 late cards sit below every other card, best first, and still say where they come from.
    const byScore = [...rows].sort((a, b) => a.score - b.score)
    const late = byScore.slice(0, 4)
    expect(late.every((r) => r.source === "far_pool" && typeof r.why.outsideUsual === "string")).toBe(true)
    expect(byScore[4].score).toBeGreaterThan(late[3].score)
    expect(new Set(late.map((r) => r.score)).size).toBe(4)
  })

  it("an outside pool that misses the pick's wait still gives late() its replacements", async () => {
    seed({ users: [{ id: "u1", selected_genres: ["indie-rock"] }], seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    // 90 names: the tail-first 36 are the blocking pool (10 can play), the first 54 the secondary (none can play, each
    // lookup 100 ms: about 2.7 s on its 2 workers, so the background is still running when the bleed lands).
    const base = Array.from({ length: 90 }, (_, i) => `Base${i}`)
    lf.similars.set("SeedA", similarRefs(base))
    for (const name of [...base.slice(0, 54), ...base.slice(64)]) h.itunes.set(name, [])
    const secondary = new Set(base.slice(0, 54).map((n) => n.toLowerCase()))
    const info = lf.artistInfo.bind(lf)
    vi.spyOn(lf, "artistInfo").mockImplementation(async (name, ...rest) => {
      if (secondary.has(name.toLowerCase())) await new Promise((r) => setTimeout(r, 100))
      return info(name, ...rest)
    })
    // The far pool plans 4 cards with no preview and has nothing else; the bleed holds the replacements.
    const dead = ["FarDead0", "FarDead1", "FarDead2", "FarDead3"]
    for (const n of dead) h.itunes.set(n, [])
    setUp(dead, 5)
    const bleed = Array.from({ length: 6 }, (_, i) => `BleedAlive${i}`)
    const { adjacentGenres } = await import("@/lib/genre/adjacency")
    const near = new Set(adjacentGenres("indie-rock", "close"))
    lf.tags = (tag) => (near.has(tag) ? bleed : [...Array.from({ length: 10 }, (_, i) => `Head${i}`), ...dead])
    // The bleed resolves for 2.3 s: past the pick's 1.5 s wait, before the secondary is done.
    const { PlayableCandidates } = await import("./playable-candidates")
    const orig = PlayableCandidates.prototype.resolve
    vi.spyOn(PlayableCandidates.prototype, "resolve").mockImplementation(async function (
      this: InstanceType<typeof PlayableCandidates>,
      names,
      o = {},
    ) {
      if (names.includes("BleedAlive0")) await new Promise((r) => setTimeout(r, 2300))
      return orig.call(this, names, o)
    })

    const result = await buildRecommendations(baseInput())
    expect(result.metrics.bleedTimedOut).toBe(true)
    await result.finish()

    // Late bleed cards stand in for the far ones that found no preview (none when the background ends before the bleed lands).
    expect(outsideRows().filter((r) => r.source === "adjacent_bleed").length).toBeGreaterThan(0)
  }, 15_000)

  it("asks for a genre under the 25% cap before one at it", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    similarOnly(16, 4) // 12 base artists can play, all rock: that genre is over the cap already
    setUp(Array.from({ length: 16 }, (_, i) => `Base${i}`), 30, "rock")
    const dead = ["FarDead0", "FarDead1", "FarDead2", "FarDead3"]
    const alive = Array.from({ length: 6 }, (_, i) => `FarAlive${i}`)
    const rock = ["FarRock0", "FarRock1"]
    const jazz = ["FarJazz0", "FarJazz1"]
    for (const n of dead) h.itunes.set(n, [])
    setUp(dead, 5, "jazz")
    setUp(alive.slice(0, 3), 10, "blues")
    setUp(alive.slice(3), 10, "folk")
    setUp(rock, 11, "rock") // better ranked than the jazz ones
    setUp(jazz, 13, "jazz")
    farList([...dead, ...alive, ...rock, ...jazz])

    await build()

    expect(cacheRows()).toHaveLength(20)
    expect(outsideRows().map((r) => r.artist_data.name).filter((n) => n.startsWith("FarJazz") || n.startsWith("FarRock")).sort()).toEqual(jazz)
  })

  it("far artists the 25% genre cap swapped out of the top replace planned ones that have no preview", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    similarOnly(14)
    for (let i = 0; i < 14; i++) setUp([`Base${i}`], 30, `genre${i % 7}`)
    const far = Array.from({ length: 10 }, (_, i) => `Far${i}`)
    setUp(far.slice(0, 4), 5, "fx") // 10 far picks in one genre: the cap swaps 6 out and keeps the 4 best, which have no preview
    setUp(far.slice(4), 10, "fx")
    for (const n of far.slice(0, 4)) h.itunes.set(n, [])
    farList(far)

    await build()

    const names = outsideRows().map((r) => String(r.artist_data.name))
    expect(names).toHaveLength(4) // the 4 planned that stayed after the cap have no preview: 4 swapped-out ones take their places
    expect(names.every((n) => ["Far4", "Far5", "Far6", "Far7", "Far8", "Far9"].includes(n))).toBe(true)
  })

  it("a thin account is not filled up: it writes what it did before when every preview works", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    similarOnly(4)
    farTags((tag) => Array.from({ length: 12 }, (_, i) => `Far-${tag}-${i}`))

    await build()

    expect(outsideRows()).toHaveLength(1) // a base of 4 has one place past the first three
    expect(cacheRows()).toHaveLength(5)
  })

  it("a thin account whose planned far card has no preview gets another far card, not more than planned", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    similarOnly(4)
    const far = Array.from({ length: 12 }, (_, i) => `Far${i}`)
    setUp(far, 10)
    for (const n of far.slice(0, 11)) h.itunes.set(n, []) // only the last one can play, and it is not the planned one
    farList(far)

    await build()

    expect(outsideRows().map((r) => r.artist_data.name)).toEqual(["Far11"])
    expect(cacheRows()).toHaveLength(5)
  })

  it("an account with history favourites only gets its 2 planned far cards, and none more", async () => {
    const fav = { name: "Fav1", plays: 300, score: 300, genres: [] }
    seed({ users: [{ id: "u1", selected_genres: [], lastfm_taste: null, statsfm_taste: { at: "2026-12-20T00:00:00.000Z", count: 1, liked: [fav] } }] })
    lf.similars.set("Fav1", similarRefs(Array.from({ length: 5 }, (_, i) => `Fav1-sim${i}`)))
    farTags((tag) => Array.from({ length: 12 }, (_, i) => `Far-${tag}-${i}`))

    await build()

    expect(outsideRows()).toHaveLength(2)
  })

  it("the reserve takes the 25% genre cap with it: one genre cannot fill every replacement", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    similarOnly(14)
    setUp(Array.from({ length: 14 }, (_, i) => `Base${i}`), 30, "rock")
    const jazz = Array.from({ length: 16 }, (_, i) => `FarJazz${i}`)
    const folk = Array.from({ length: 6 }, (_, i) => `FarFolk${i}`)
    jazz.forEach((n, i) => setUp([n], 1 + i, "jazz")) // the rarer the better: FarJazz0 to 9 are the 10 planned cards
    setUp(folk, 30, "folk")
    for (const n of jazz.slice(0, 10)) h.itunes.set(n, []) // none of the planned cards has a preview
    farList([...jazz, ...folk])

    await build()

    const outside = outsideRows().map((r) => String(r.artist_data.name))
    expect(outside).toHaveLength(6)
    expect(outside.filter((n) => n.startsWith("FarJazz")).length).toBe(5) // the cap's 25% of 20, and folk takes the sixth
  })

  it("a far pool that arrives after the 1.5 s wait still gives replacements", async () => {
    seed({ users: [{ id: "u1", selected_genres: ["indie-rock"] }], seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    similarOnly(14)
    const { adjacentGenres } = await import("@/lib/genre/adjacency")
    const adjacent = new Set<string>(adjacentGenres("indie-rock", "close"))
    const orig = lf.tagTopArtists
    lf.tagTopArtists = async (tag: string, limit?: number) => {
      if (!adjacent.has(tag)) await new Promise((r) => setTimeout(r, 1800)) // only the far pool's tags are slow
      return orig(tag, limit)
    }
    farTags((tag) => Array.from({ length: 40 }, (_, i) => {
      const n = adjacent.has(tag) ? `Adj-${tag}-${i}` : `Far-${tag}-${i}`
      if (adjacent.has(tag)) h.itunes.set(n, []) // the planned adjacent cards have no preview
      return n
    }))
    try {
      const b1 = await buildRecommendations(baseInput())
      await new Promise((r) => setTimeout(r, 2500)) // the far pool missed the wait but is done when finish() runs
      await b1.finish()
    } finally { lf.tagTopArtists = orig }

    expect(outsideRows().some((r) => r.source === "far_pool")).toBe(true)
  }, 15000)

  describe("a far pool slower than the first previews (#163)", () => {
    /** One build over `n` similar artists. The far pool is in at once, or held until tier 1 returned ("held") or for 100 ms ("late"). */
    const run = async (n: number, pool: "in" | "held" | "late", dead?: string) => {
      seed({ users: [{ id: "u1", selected_genres: ["indie-rock"] }], seed_artists: [{ user_id: "u1", name: "SeedA" }] })
      similarOnly(n)
      for (let i = 0; i < n; i++) setUp([`Base${i}`], 40 - i) // each its own score, the last one best
      if (dead) h.itunes.set(dead, [])
      farTags((tag) => Array.from({ length: 40 }, (_, i) => `Far-${tag}-${i}`))
      let release = () => {}
      const gate = pool === "in" ? Promise.resolve() : new Promise<void>((r) => { release = r })
      const orig = lf.tagTopArtists
      lf.tagTopArtists = async (tag: string, limit?: number) => { if (tag !== "indie-rock") await gate; return orig(tag, limit) }
      const log = vi.spyOn(console, "log").mockImplementation(() => {})
      const timer = pool === "late" ? setTimeout(release, 100) : undefined
      try {
        const b = await buildRecommendations(baseInput())
        const first = cacheRows().map((r) => String(r.artist_data.name))
        const early = /^\[engine\] tier1 .* early=(\d)/.exec(log.mock.calls.map((c) => String(c[0])).find((l) => l.startsWith("[engine] tier1"))!)?.[1]
        release()
        await b.finish()
        const cards = [...cacheRows()].sort((a, z) => z.score - a.score).map((r) => ({ name: String(r.artist_data.name), score: r.score, source: r.source }))
        return { first, early, cards }
      } finally { clearTimeout(timer); lf.tagTopArtists = orig; log.mockRestore() }
    }

    it("the top three show first, and the far picks join behind them: the same cards and scores as with a fast pool", async () => {
      const slow = await run(20, "held")
      const fast = await run(20, "in")

      expect(slow.first).toEqual(["Base19", "Base18", "Base17"])
      expect(slow.early).toBe("1")
      expect(fast.first).toHaveLength(5) // pools that are in already: the usual first batch, no head start for three
      expect(fast.early).toBe("0")
      expect(slow.cards).toEqual(fast.cards)
      expect(slow.cards.slice(0, 3).map((c) => c.name)).toEqual(slow.first)
      expect(slow.cards.filter((c) => c.source === "far_pool")).toHaveLength(10)
    })

    it("a pick too short for that waits for the pool", async () => {
      const slow = await run(8, "late")
      const fast = await run(8, "in")

      expect(slow.early).toBe("0")
      expect(slow.first).toEqual(fast.first)
      expect(slow.cards).toEqual(fast.cards)
    })

    it("one of the three without a preview: waits for the pool rather than show two cards", async () => {
      const slow = await run(20, "late", "Base18")
      const fast = await run(20, "in", "Base18")

      expect(slow.early).toBe("0")
      expect(slow.first.length).toBeGreaterThanOrEqual(3)
      expect(slow.first).not.toContain("Base18")
      expect(slow.cards).toEqual(fast.cards)
    })
  })

  it("leaves out the far artists that another tier wrote already, so fresh ones get their places", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    const names = Array.from({ length: 90 }, (_, i) => `N${i}`)
    lf.similars.set("SeedA", similarRefs(names)) // tail first: N89..N54 are asked first, N53..N0 are the secondary pool
    const playable = new Set(["N89", "N88", ...names.slice(44, 54)])
    for (const n of names) if (!playable.has(n)) h.itunes.set(n, [])
    const dead = Array.from({ length: 10 }, (_, i) => `FarDead${i}`)
    for (const n of dead) h.itunes.set(n, [])
    // Obscurity ranks them: 10 dead ones take the slots, then 5 the secondary pool writes anyway, then 5 fresh ones.
    const fresh = Array.from({ length: 5 }, (_, i) => `FarNew${i}`)
    const written = names.slice(44, 49)
    for (const n of dead) lf.enrichment.set(n.toLowerCase(), { genres: ["indie"], popularity: 5 })
    for (const n of written) lf.enrichment.set(n.toLowerCase(), { genres: ["indie"], popularity: 10 })
    for (const n of fresh) lf.enrichment.set(n.toLowerCase(), { genres: ["indie"], popularity: 20 })
    const head = Array.from({ length: 10 }, (_, i) => `Head${i}`) // the far pool reads each tag from its 11th artist on
    farTags(() => [...head, ...dead, ...written, ...fresh])

    await build()

    expect(outsideRows().map((r) => r.artist_data.name).sort()).toEqual(fresh) // all five, not three after five repeats
    expect(cacheRows()).toHaveLength(2 + 10 + 5)
  })

  it("counts the rows it only re-queued as part of the 20", async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `f0000000-0000-4000-8000-0000000001${String(i).padStart(2, "0")}`)
    const future = new Date(Date.now() + 86400_000).toISOString()
    const fiveDaysAgo = new Date(Date.now() - 5 * 86400_000).toISOString()
    seed({
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
      artists: ids.map((id, i) => artistsRow(id, `Base${i + 12}`)),
      recommendation_cache: ids.map((id, i) => ({ id: `c${i}`, user_id: "u1", artist_id: id, seen_at: null, skip_at: null, created_at: fiveDaysAgo, expires_at: future })),
    })
    similarOnly(22)
    farTags((tag) => Array.from({ length: 12 }, (_, i) => { const n = `Far-${tag}-${i}`; h.itunes.set(n, []); return n }))

    await build()

    expect(asked("Far-")).toBeLessThanOrEqual(10) // the 10 picks; no reserve: 10 new and 10 re-queued make 20
  })

  it("leaves out far artists above the underground limit, as the slots do", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    similarOnly(5)
    for (let i = 0; i < 6; i++) lf.enrichment.set(`farhi${i}`, { genres: ["indie"], popularity: 60 })
    farTags(() => [...Array.from({ length: 4 }, (_, i) => `FarLo${i}`), ...Array.from({ length: 6 }, (_, i) => `FarHi${i}`)])
    for (const n of ["FarLo0", "FarLo1", "FarLo2", "FarLo3"]) h.itunes.set(n, [])

    await build({ undergroundMode: true })

    expect(asked("FarHi")).toBe(0)
  })

  it("asks about at most 20 adjacent artists beyond the slots when none has a preview", async () => {
    seed({ users: [{ id: "u1", selected_genres: ["indie-rock"] }], seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    similarOnly(14, 9)
    const { adjacentGenres } = await import("@/lib/genre/adjacency")
    for (const tag of adjacentGenres("indie-rock", "close")) {
      const names = Array.from({ length: 40 }, (_, i) => `Adj-${tag}-${i}`)
      for (const n of names) h.itunes.set(n, [])
      tagArtists.set(tag, names)
    }

    await build()

    expect(asked("Adj-")).toBeGreaterThan(10) // past the slots
    expect(asked("Adj-")).toBeLessThanOrEqual(10 + 20) // the slots, then one Feed's worth of reserve
  })
})

describe("buildRecommendations — the build's settings reach the scorer (#288)", () => {
  /** Score of one warm artist (popularity 42, one seed) under the given settings. */
  async function scoreOf(settings: { popularityCurve: number; undergroundMode?: boolean }) {
    seed({
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
      artists: [artistsRow("00000000-0000-4000-8000-000000000001", "Warm0", { popularity: 42 })],
    })
    lf.similars.set("SeedA", similarRefs(["Warm0"]))
    await (await buildRecommendations({ ...baseInput(), ...settings })).finish()
    return cacheRows().find((r) => r.artist_data.name === "Warm0")!.score as number
  }

  it("a steeper popularity curve lowers the score", async () => {
    const flat = await scoreOf({ popularityCurve: 0.95 })
    expect(await scoreOf({ popularityCurve: 0.9 })).toBeLessThan(flat)
  })

  it("underground mode squares the obscurity into the score", async () => {
    const plain = await scoreOf({ popularityCurve: 0.95 })
    expect(await scoreOf({ popularityCurve: 0.95, undergroundMode: true })).toBeCloseTo(plain * 0.58 ** 2)
  })
})

// ── #175 F17: writeScored fails safe when its cooldown read errors ──────────
describe("buildRecommendations — writeScored cooldown read error (#175 F17)", () => {
  it("writes nothing (never nulls an existing seen_at) when the cooldown read fails", async () => {
    const oldId = "f0000000-0000-4000-8000-000000000003"
    const seenAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString()
    seed({
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
      artists: [artistsRow(oldId, "SeenLongAgo")],
      recommendation_cache: [{ user_id: "u1", artist_id: oldId, seen_at: seenAt, skip_at: null }],
    })
    lf.similars.set("SeedA", similarRefs(["SeenLongAgo", "Fresh0"]))
    // Fail only writeScored's `.in('artist_id', ids)` read on recommendation_cache.
    const origFrom = h.fake.client.from
    h.fake.client.from = (t: string) => {
      const q = origFrom(t)
      if (t === "recommendation_cache") {
        q.in = () => ({
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          then: (res: (v: any) => any) => Promise.resolve({ data: null, error: { message: "boom" } }).then(res),
        })
      }
      return q
    }
    vi.spyOn(console, "error").mockImplementation(() => {})

    const result = await buildRecommendations(baseInput())
    await result.finish()

    expect(result.count).toBe(0)
    // #175 R7: a failed write is not an empty pool — no soften runs, no toast.
    expect(lf.calls.similar).toEqual(["SeedA", "Fresh0", "SeenLongAgo"]) // the seed + its 2nd hop, once
    const rows = cacheRows()
    expect(rows).toHaveLength(1)
    expect(rows[0].seen_at).toBe(seenAt)
  })
})

describe("buildRecommendations — preview source outage", () => {
  it("every confirm failing at the source is not an empty pool: no soften run, no cold-start rows", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    const names = Array.from({ length: 12 }, (_, i) => `Fresh${i}`)
    lf.similars.set("SeedA", similarRefs(names))
    for (const n of names) h.itunes.set(n, null) // null = iTunes failed (a real "no tracks" is [])
    vi.spyOn(console, "error").mockImplementation(() => {})

    const result = await buildRecommendations(baseInput())
    await result.finish()

    expect(result.count).toBe(0)
    expect(lf.calls.similar.filter((n) => n === "SeedA")).toHaveLength(1) // the pipeline ran once
    expect(cacheRows()).toEqual([])
  })

  it("iTunes finding nothing while Deezer fails writes no 'no preview' row and is not an outage: the Feed still softens (#284)", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    const names = Array.from({ length: 12 }, (_, i) => `Fresh${i}`)
    lf.similars.set("SeedA", similarRefs(names))
    for (const n of names) h.itunes.set(n, [])
    h.deezer = null
    vi.spyOn(console, "error").mockImplementation(() => {})

    const result = await buildRecommendations(baseInput())
    await result.finish()

    expect(lf.calls.similar.filter((n) => n === "SeedA").length).toBeGreaterThan(1) // it ran again, widened
  })

  it("one failed lookup among genuine no-preview answers is an empty pool: it still softens", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    const names = Array.from({ length: 12 }, (_, i) => `Fresh${i}`)
    lf.similars.set("SeedA", similarRefs(names))
    for (const n of names) h.itunes.set(n, []) // a real "no tracks"
    h.itunes.set("Fresh3", null) // one iTunes 500
    vi.spyOn(console, "error").mockImplementation(() => {})

    const result = await buildRecommendations(baseInput())
    await result.finish()

    expect(lf.calls.similar.filter((n) => n === "SeedA").length).toBeGreaterThan(1) // it ran again, widened
  })
})

describe("buildRecommendations — one row per artist in a write", () => {
  it("two secondary spellings resolving to one artist id are written as one row, and the batch lands", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    // tail-first round robin: the LAST 36 refs fill the blocking pool, the first two are secondary.
    lf.similars.set("SeedA", similarRefs(["Sigur Ros", "Sigur Rós", "Later0", ...Array.from({ length: 36 }, (_, i) => `Base${i}`)]))
    const { PlayableCandidates } = await import("./playable-candidates")
    const orig = PlayableCandidates.prototype.resolve
    vi.spyOn(PlayableCandidates.prototype, "resolve").mockImplementation(async function (
      this: InstanceType<typeof PlayableCandidates>,
      names,
      o = {},
    ) {
      const out = await orig.call(this, names, o)
      const one = out.artists.get("Sigur Rós")
      if (one && out.artists.has("Sigur Ros")) out.artists.set("Sigur Ros", one)
      return out
    })
    // The fake accepts a repeated conflict key; Postgres rejects the whole statement (21000). Assert on the payloads.
    const payloads: Row[][] = []
    const origFrom = h.fake.client.from
    h.fake.client.from = (t: string) => {
      const q = origFrom(t)
      if (t === "recommendation_cache") {
        const origUpsert = q.upsert
        q.upsert = (rows: Row[], o: unknown) => {
          payloads.push(rows)
          return origUpsert(rows, o)
        }
      }
      return q
    }

    const result = await buildRecommendations(baseInput())
    await result.finish()

    for (const rows of payloads) expect(new Set(rows.map((r) => r.artist_id)).size).toBe(rows.length)
    const secondary = cacheRows().filter((r) => r.source === "multi_source_secondary")
    expect(secondary.filter((r) => r.artist_data.name === "Sigur Rós")).toHaveLength(1)
    expect(secondary.some((r) => r.artist_data.name === "Later0")).toBe(true)
  })
})

describe("buildRecommendations — failed secondary resolve (#284)", () => {
  it("keeps the cards already confirmed and leaves no unhandled rejection", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    lf.similars.set("SeedA", similarRefs(["Later0", "Later1", ...Array.from({ length: 36 }, (_, i) => `Base${i}`)]))
    const { PlayableCandidates } = await import("./playable-candidates")
    const orig = PlayableCandidates.prototype.resolve
    vi.spyOn(PlayableCandidates.prototype, "resolve").mockImplementation(async function (
      this: InstanceType<typeof PlayableCandidates>,
      names,
      o = {},
    ) {
      if (names.includes("Later0")) throw new Error("secondary boom")
      return orig.call(this, names, o)
    })
    vi.spyOn(console, "error").mockImplementation(() => {})
    const unhandled = vi.fn()
    process.on("unhandledRejection", unhandled)
    try {
      const result = await buildRecommendations(baseInput())
      await result.finish()
      await new Promise((r) => setTimeout(r, 20))
    } finally {
      process.off("unhandledRejection", unhandled)
    }
    expect(unhandled).not.toHaveBeenCalled()
    expect(cacheRows().length).toBeGreaterThan(0)
  })
})

// ── Deep review #352: budgets and outages ─────────────────────────────────────
describe("buildRecommendations — outages go straight to cold start (#352)", () => {
  it("getInfo failing for every similar artist (no name-cache hits) still tries cold start", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    vi.spyOn(console, "error").mockImplementation(() => {})
    lf.similars.set("SeedA", similarRefs(["Fail0", "Fail1", "Fail2"]))
    vi.spyOn(lf, "similarArtists").mockImplementation(async (name: string) => {
      lf.calls.similar.push(name)
      if (name === "SeedA") return similarRefs(["Fail0", "Fail1", "Fail2"])
      return name.includes("-") ? [] : similarRefs([`${name}-x`, `${name}-y`])
    })
    // Only the Fail* names (the user's own run) lose their getInfo; the cold-start names answer.
    const info = lf.artistInfo
    vi.spyOn(lf, "artistInfo").mockImplementation(async (name: string) => {
      if (name.startsWith("Fail")) return null // a failed getInfo is an uncached null
      return info(name)
    })
    const result = await buildRecommendations(baseInput())
    await result.finish()
    expect(result.sourceDown).toBeFalsy()
    expect(cacheRows().every((r) => r.source.startsWith("soften_cold_start"))).toBe(true)
    expect(cacheRows().length).toBeGreaterThan(0)
  })

  it("a run that never reached its seeds' similar lists is not repeated with a higher play threshold", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }, { user_id: "u1", name: "SeedB" }] })
    vi.spyOn(console, "error").mockImplementation(() => {})
    const spy = vi.spyOn(lf, "similarArtists").mockImplementation(async (name: string) => {
      lf.calls.similar.push(name)
      if (name.startsWith("Seed")) throw new Error("lastfm timed out")
      return name.includes("-") ? [] : similarRefs([`${name}-x`, `${name}-y`])
    })
    const result = await buildRecommendations(baseInput())
    await result.finish()
    spy.mockRestore()
    expect(lf.calls.similar.filter((n) => n === "SeedA")).toHaveLength(2)
    expect(lf.calls.similar.filter((n) => n === "SeedB")).toHaveLength(2)
    expect(cacheRows().length).toBeGreaterThan(0)
  })
})

describe("buildRecommendations — a discarded soften run stops (#352)", () => {
  it("its secondary resolve gets a signal, aborted once the next run starts", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    lf.similars.set("SeedA", similarRefs(Array.from({ length: 60 }, (_, i) => `Base${i}`)))
    h.itunes.set("Base-none", null)
    for (let i = 0; i < 60; i++) h.itunes.set(`Base${i}`, []) // every lookup answers "no preview": the run writes nothing and softens
    const { PlayableCandidates } = await import("./playable-candidates")
    const orig = PlayableCandidates.prototype.resolve
    const secondary: Array<AbortSignal | undefined> = []
    vi.spyOn(PlayableCandidates.prototype, "resolve").mockImplementation(async function (
      this: InstanceType<typeof PlayableCandidates>,
      names,
      o = {},
    ) {
      if (names.includes("Base0")) secondary.push(o.signal) // tail-first: the first refs are secondary
      return orig.call(this, names, o)
    })
    vi.spyOn(console, "error").mockImplementation(() => {})
    const result = await buildRecommendations(baseInput())
    await result.finish()
    expect(lf.calls.similar.filter((n) => n === "SeedA").length).toBeGreaterThan(1) // it softened: ran again
    expect(secondary.length).toBeGreaterThan(0)
    expect(secondary[0]?.aborted).toBe(true)
  })
})

describe("buildRecommendations — finish() stops at its signal (#352)", () => {
  const bigPool = () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    lf.similars.set("SeedA", similarRefs(Array.from({ length: 60 }, (_, i) => `Base${i}`)))
  }

  it("a signal already aborted writes nothing past tier 1, and still saves the confirmed previews", async () => {
    bigPool()
    const result = await buildRecommendations(baseInput())
    const written = cacheRows().length
    const stop = new AbortController()
    stop.abort()
    await result.finish(stop.signal)
    expect(cacheRows()).toHaveLength(written)
    expect(tracksCacheRows().length).toBeGreaterThan(0)
  })

  it("a signal that fires while tier 2 confirms stops before the next write", async () => {
    bigPool()
    const result = await buildRecommendations(baseInput())
    const written = cacheRows().length
    const stop = new AbortController()
    h.onItunes = () => stop.abort() // the first lookup tier 2 makes
    await result.finish(stop.signal)
    expect(cacheRows()).toHaveLength(written)
  })

  it("a signal that fires while the secondary pool confirms keeps tier 2's cards and writes none of the pool's", async () => {
    bigPool()
    const result = await buildRecommendations(baseInput())
    const stop = new AbortController()
    h.onItunes = (name) => { if (name === "Base23") stop.abort() } // the first lookup of the secondary pool (tier 2 stops at Base40)
    await result.finish(stop.signal)
    expect(cacheRows()).toHaveLength(20)
    expect(cacheRows().some((r) => r.artist_data.name === "Base23")).toBe(false)
  })

  it("without a signal it finishes the Feed as before", async () => {
    bigPool()
    const result = await buildRecommendations(baseInput())
    const written = cacheRows().length
    await result.finish()
    expect(cacheRows().length).toBeGreaterThan(written)
  })
})

// ── #175 F19: tier1 log fields keep their baseline meaning ──────────────────
describe("buildRecommendations — tier1 log semantics (#175 F19)", () => {
  it("cands counts pre-gate resolved ids; filtListened counts distinct listened ids", async () => {
    const knownId = "f0000000-0000-4000-8000-000000000004"
    seed({
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
      artists: [artistsRow(knownId, "Known")],
      listened_artists: [{ id: "l1", user_id: "u1", artist_id: knownId, play_count: 99 }],
    })
    lf.similars.set("SeedA", similarRefs(["Known", "Fresh0", "Fresh1"]))
    const log = vi.spyOn(console, "log").mockImplementation(() => {})

    await buildRecommendations(baseInput())

    const tier1 = log.mock.calls.map((c) => String(c[0])).find((l) => l.startsWith("[engine] tier1"))
    expect(tier1).toContain("filtListened=1 ")
    expect(tier1).toContain("cands=3 ")
  })
})

// ── #175 F20: seed provenance survives casing differences ───────────────────
describe("buildRecommendations — seed provenance casing (#175 F20)", () => {
  it("credits every seed that surfaced a candidate, whatever casing each used", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }, { user_id: "u1", name: "SeedB" }] })
    lf.similars.set("SeedA", similarRefs(["Boards of Canada"]))
    lf.similars.set("SeedB", similarRefs(["Boards Of Canada"]))

    const result = await buildRecommendations(baseInput())
    await result.finish()

    const row = cacheRows().find((r) => r.artist_data?.name.toLowerCase() === "boards of canada")
    expect(row?.why.sourceArtists.sort()).toEqual(["SeedA", "SeedB"])
  })
})

// ── #175 F26 (owner decision D1): seen > 7 days ago resurfaces ──────────────
describe("buildRecommendations — resurfacing (#175 F26 / D1)", () => {
  it("a seen-long-ago artist is rewritten unseen with a fresh created_at and reaches the feed; dismissed stays hidden", async () => {
    const oldId = "f0000000-0000-4000-8000-000000000005"
    const skipId = "f0000000-0000-4000-8000-000000000006"
    const longAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString()
    seed({
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
      artists: [artistsRow(oldId, "SeenLongAgo"), artistsRow(skipId, "Dismissed")],
      recommendation_cache: [
        { id: "c1", user_id: "u1", artist_id: oldId, seen_at: longAgo, skip_at: null, created_at: longAgo, expires_at: longAgo },
        { id: "c2", user_id: "u1", artist_id: skipId, seen_at: longAgo, skip_at: longAgo, created_at: longAgo, expires_at: longAgo },
      ],
    })
    lf.similars.set("SeedA", similarRefs(["SeenLongAgo", "Dismissed", "Fresh0"]))

    const result = await buildRecommendations(baseInput())
    await result.finish()

    const resurfaced = cacheRows().find((r) => r.artist_id === oldId)!
    expect(resurfaced.seen_at).toBeNull()
    expect(new Date(resurfaced.created_at).getTime()).toBeGreaterThan(Date.now() - 60_000)
    const dismissed = cacheRows().find((r) => r.artist_id === skipId)!
    expect(dismissed.skip_at).toBe(longAgo) // untouched

    const ids = (await feedCards()).map((c) => c.id)
    expect(ids).toContain(oldId)
    expect(ids).not.toContain(skipId)
  })

  it("never puts skip_at in an upsert payload (a concurrent dismiss can't be overwritten)", async () => {
    const oldId = "f0000000-0000-4000-8000-000000000007"
    const longAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString()
    seed({
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
      artists: [artistsRow(oldId, "SeenLongAgo")],
      recommendation_cache: [{ id: "c1", user_id: "u1", artist_id: oldId, seen_at: longAgo, skip_at: null, created_at: longAgo }],
    })
    lf.similars.set("SeedA", similarRefs(["SeenLongAgo", "Fresh0"]))
    const payloads: Row[][] = []
    const origFrom = h.fake.client.from
    h.fake.client.from = (t: string) => {
      const q = origFrom(t)
      if (t === "recommendation_cache") {
        const origUpsert = q.upsert
        q.upsert = (rows: Row[], o: unknown) => {
          payloads.push(rows)
          return origUpsert(rows, o)
        }
      }
      return q
    }

    const result = await buildRecommendations(baseInput())
    await result.finish()

    expect(payloads.length).toBeGreaterThan(0)
    for (const rows of payloads) {
      for (const r of rows) expect(r).not.toHaveProperty("skip_at")
      // One column set per upsert (PostgREST nulls keys missing from some rows).
      const keySets = new Set(rows.map((r) => Object.keys(r).sort().join(",")))
      expect(keySets.size).toBe(1)
    }
  })
})

// ── #175 F15: genre seeds request the default tag limit ─────────────────────
describe("buildRecommendations — genre seed tag limit (#175 F15)", () => {
  it("asks Last.fm for the default 20 artists per selected genre (not the array index)", async () => {
    const genres = ["g-a", "g-b", "g-c", "g-d", "g-e"]
    seed({ users: [{ id: "u1", selected_genres: genres }] })
    const limits = new Map<string, number[]>()
    lf.tags = (tag, limit) => {
      limits.set(tag, [...(limits.get(tag) ?? []), limit])
      return []
    }

    await buildRecommendations(baseInput())

    for (const g of genres) expect(limits.get(g)).toEqual([20])
  })
})

// ── #216: every selected genre gets a turn ──────────────────────────────────
describe("buildRecommendations — genre seeds are sampled per build (#216)", () => {
  it("twelve selected genres: five tag lookups per build, and not always the first five", async () => {
    const genres = Array.from({ length: 12 }, (_, i) => `g-${i}`)
    const seededBy = async (random: number) => {
      seed({ users: [{ id: "u1", selected_genres: genres }] })
      const asked: string[] = []
      lf.tags = (tag) => {
        if (genres.includes(tag)) asked.push(tag)
        return []
      }
      const spy = vi.spyOn(Math, "random").mockReturnValue(random)
      await buildRecommendations(baseInput())
      spy.mockRestore()
      return asked.sort()
    }
    const a = await seededBy(0.999) // shuffle leaves the order as selected
    const b = await seededBy(0) // shuffle rotates the list
    expect(a).toEqual(["g-0", "g-1", "g-2", "g-3", "g-4"])
    expect(new Set(b).size).toBe(5)
    expect(b).not.toEqual(a)
  })
})

describe("buildRecommendations — liked artists seed the feed", () => {
  it("a liked artist with no recommendation_cache row still becomes a seed", async () => {
    const likedId = "1c000000-0000-4000-8000-000000000001"
    seed({
      artists: [artistsRow(likedId, "LikedLongAgo")],
      feedback: [{ id: "fb1", user_id: "u1", artist_id: likedId, signal: "thumbs_up", deleted_at: null }],
    })
    lf.similars.set("LikedLongAgo", similarRefs(["FromLike"]))

    await buildRecommendations(baseInput())

    expect(lf.calls.similar).toContain("LikedLongAgo")
    expect(cacheRows().map((r) => r.artist_data.name)).toEqual(["FromLike"])
  })
})

// ── #175 F-A: onboarding seed artists always shape the feed ─────────────────
describe("buildRecommendations — picked seeds always used (#175 F-A)", () => {
  it("every picked seed is fanned out even when genre tags add 40 names; picks are never recommended back", async () => {
    const picks = ["PickA", "PickB", "PickC"]
    for (let run = 0; run < 5; run++) {
      seed({
        users: [{ id: "u1", selected_genres: ["g-a", "g-b"] }],
        seed_artists: picks.map((name) => ({ user_id: "u1", name })),
      })
      lf.reset()
      lf.tags = (tag) => Array.from({ length: 20 }, (_, i) => `${tag}-artist${i}`)
      // Every genre seed's similars include a picked seed: it must never come back as a rec.
      for (const g of ["g-a", "g-b"]) {
        for (let i = 0; i < 20; i++) lf.similars.set(`${g}-artist${i}`, similarRefs(["pickc", `${g}-${i}-sim`]))
      }
      for (const p of picks) lf.similars.set(p, similarRefs([`${p}-sim`]))

      const result = await buildRecommendations(baseInput())
      await result.finish()

      for (const p of picks) expect(lf.calls.similar).toContain(p)
      // The seed cap still holds (2nd-hop lookups are the "-sim" names and "pickc").
      expect(lf.calls.similar.filter((n) => !n.endsWith("-sim") && n !== "pickc").length).toBe(10)
      const names = cacheRows().map((r) => r.artist_data?.name.toLowerCase())
      expect(names.length).toBeGreaterThan(0)
      expect(names).not.toContain("pickc")
    }
  })
})

// ── #175 F-B (owner decision D1): liked / saved never resurface ─────────────
describe("buildRecommendations — liked and saved never resurface (#175 F-B)", () => {
  it("thumbs-up and saved artists stay hidden past the cooldown and after their cache row is gone", async () => {
    const id = (n: number) => `f0000000-0000-4000-8000-0000000000${10 + n}`
    const longAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString()
    const old = { seen_at: longAgo, skip_at: null, created_at: longAgo, expires_at: longAgo }
    seed({
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
      artists: [
        artistsRow(id(1), "LikedOld"),
        artistsRow(id(2), "SavedOld"),
        artistsRow(id(3), "LikedGone"),
        artistsRow(id(4), "PassedBy"),
      ],
      feedback: [
        { id: "fb1", user_id: "u1", artist_id: id(1), signal: "thumbs_up", deleted_at: null },
        { id: "fb2", user_id: "u1", artist_id: id(3), signal: "thumbs_up", deleted_at: null },
      ],
      saves: [{ id: "sv1", user_id: "u1", artist_id: id(2) }],
      recommendation_cache: [
        { id: "c1", user_id: "u1", artist_id: id(1), ...old },
        { id: "c2", user_id: "u1", artist_id: id(2), ...old },
        { id: "c4", user_id: "u1", artist_id: id(4), ...old },
      ],
    })
    lf.similars.set("SeedA", similarRefs(["LikedOld", "SavedOld", "LikedGone", "PassedBy"]))

    const result = await buildRecommendations(baseInput())
    await result.finish()

    const byId = new Map(cacheRows().map((r) => [r.artist_id, r]))
    expect(byId.get(id(1))!.seen_at).toBe(longAgo)
    expect(byId.get(id(2))!.seen_at).toBe(longAgo)
    expect(byId.has(id(3))).toBe(false)
    expect(byId.get(id(4))!.seen_at).toBeNull() // scrolled-past still resurfaces (D1)
  })
})

// ── #175 F-E: one doorway across soften runs ────────────────────────────────
describe("buildRecommendations — one identity across soften runs (#175 F-E)", () => {
  it("a softened build mints each secondary name once", async () => {
    const primaryNames = Array.from({ length: 36 }, (_, i) => `Heard${i}`)
    const secondaryNames = Array.from({ length: 6 }, (_, i) => `Later${i}`)
    seed({
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
      // play_count 7: over threshold 5 (run 1 → empty), under 10 (soften run passes).
      listened_artists: primaryNames.map((n, i) => ({ id: `l${i}`, user_id: "u1", artist_id: null, lastfm_artist_name: n, play_count: 7 })),
    })
    // tail-first round robin: the LAST 36 refs fill the blocking pool.
    lf.similars.set("SeedA", similarRefs([...secondaryNames, ...primaryNames]))

    const result = await buildRecommendations(baseInput())
    await result.finish()
    expect(cacheRows().length).toBeGreaterThan(0)
    expect(cacheRows().every((r) => r.source.startsWith("soften_play_threshold"))).toBe(true)

    const counts = new Map<string, number>()
    for (const a of h.fake.tables.artists) counts.set(a.name_lower, (counts.get(a.name_lower) ?? 0) + 1)
    for (const n of secondaryNames) expect(counts.get(n.toLowerCase())).toBe(1)
  })
})

// ── #175 R4: a dismiss racing the resurface write is never undone ───────────
describe("buildRecommendations — resurface lost update (#175 R4)", () => {
  it("a dismiss landing between writeScored's read and its write keeps seen_at and skip_at", async () => {
    const oldId = "f0000000-0000-4000-8000-000000000020"
    const longAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString()
    seed({
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
      artists: [artistsRow(oldId, "SeenLongAgo")],
      recommendation_cache: [
        { id: "c1", user_id: "u1", artist_id: oldId, seen_at: longAgo, skip_at: null, created_at: longAgo, expires_at: longAgo },
      ],
    })
    lf.similars.set("SeedA", similarRefs(["SeenLongAgo", "Fresh0"]))
    let dismissedAt: string | null = null
    const origFrom = h.fake.client.from
    h.fake.client.from = (t: string) => {
      const q = origFrom(t)
      if (t === "recommendation_cache") {
        const origIn = q.in
        // writeScored's cooldown read: once it has returned, the user dismisses (rpc stamps both).
        q.in = (col: string, vals: unknown[]) => {
          origIn(col, vals)
          return {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            then: (res: (v: any) => any, rej?: (e: any) => any) =>
              q.then((v: { data: Row[] }) => {
                const row = cacheRows().find((r) => r.artist_id === oldId)!
                if (!dismissedAt && v.data?.some((r) => r.artist_id === oldId)) {
                  dismissedAt = new Date().toISOString()
                  row.seen_at = dismissedAt
                  row.skip_at = dismissedAt
                }
                return v
              }).then(res, rej),
          }
        }
      }
      return q
    }

    const result = await buildRecommendations(baseInput())
    await result.finish()

    expect(dismissedAt).not.toBeNull()
    const row = cacheRows().find((r) => r.artist_id === oldId)!
    expect(row.seen_at).toBe(dismissedAt)
    expect(row.skip_at).toBe(dismissedAt)
  })

  it("#175 F-C: a re-written unseen row gets a fresh created_at so tonight's 3-day expiry skips it", async () => {
    const unseenId = "f0000000-0000-4000-8000-000000000021"
    const fiveDaysAgo = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString()
    const future = new Date(Date.now() + 86400_000).toISOString()
    seed({
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
      artists: [artistsRow(unseenId, "StillUnseen")],
      recommendation_cache: [
        { id: "c1", user_id: "u1", artist_id: unseenId, seen_at: null, skip_at: null, created_at: fiveDaysAgo, expires_at: future },
      ],
    })
    lf.similars.set("SeedA", similarRefs(["StillUnseen", "Fresh0"]))

    const result = await buildRecommendations(baseInput())
    await result.finish()

    const row = cacheRows().find((r) => r.artist_id === unseenId)!
    expect(row.seen_at).toBeNull()
    const threeDaysAgo = Date.now() - 3 * 24 * 60 * 60 * 1000
    expect(new Date(row.created_at).getTime()).toBeGreaterThan(threeDaysAgo) // the cron's expiry cutoff
    // Brand-new rows are stamped on the same clock (replace mode's cutoff compares against it).
    const fresh = cacheRows().find((r) => r.artist_data?.name === "Fresh0")!
    expect(new Date(fresh.created_at).getTime()).toBeGreaterThan(threeDaysAgo)
  })
})

// ── Gen perf: bleed tuning + overlap, exclusion rows read once ─────────────
describe("buildRecommendations — adjacent bleed resolve (perf)", () => {
  it("runs with the primary resolver tuning and starts before the primary resolve finishes", async () => {
    seed({
      users: [{ id: "u1", selected_genres: ["indie-rock"] }],
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
    })
    lf.similars.set("SeedA", similarRefs(Array.from({ length: 10 }, (_, i) => `Base${i}`)))
    const { adjacentGenres } = await import("@/lib/genre/adjacency")
    for (const tag of adjacentGenres("indie-rock", "close")) tagArtists.set(tag, ["BleedArtist"])
    // Pin the far pool's seed: its random leaves land on one of these tags ~1 run in 50, and
    // the far pool, read first, then claims BleedArtist as `far_pool`.
    vi.spyOn(Math, "random").mockReturnValue(0.42)

    const { PlayableCandidates } = await import("./playable-candidates")
    const orig = PlayableCandidates.prototype.resolve
    const events: string[] = []
    const opts: Record<string, unknown> = {}
    vi.spyOn(PlayableCandidates.prototype, "resolve").mockImplementation(async function (
      this: InstanceType<typeof PlayableCandidates>,
      names,
      o = {},
    ) {
      const kind = names.includes("BleedArtist") ? "bleed" : names.includes("Base0") ? "primary" : "other"
      opts[kind] = { concurrency: o.concurrency }
      events.push(`start:${kind}`)
      const out = await orig.call(this, names, o)
      events.push(`end:${kind}`)
      return out
    })

    const result = await buildRecommendations(baseInput())
    await result.finish()

    expect(opts.bleed).toEqual(opts.primary)
    expect(opts.primary).toEqual({ concurrency: 6 })
    expect(events.indexOf("start:bleed")).toBeGreaterThan(-1)
    expect(events.indexOf("start:bleed")).toBeLessThan(events.indexOf("end:primary"))
    expect(cacheRows().some((r) => r.source === "adjacent_bleed")).toBe(true)
    expect(result.metrics.bleedMs).toEqual(expect.any(Number))
    expect(result.metrics.gatherMs).toEqual(expect.any(Number))
  })
})

describe("buildRecommendations — full-pick secondary resolve (perf)", () => {
  it("runs on 2 workers, so it leaves the Last.fm gate to the blocking resolves", async () => {
    seed({ users: [{ id: "u1", selected_genres: [] }], seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    lf.similars.set("SeedA", similarRefs(Array.from({ length: 60 }, (_, i) => `Base${i}`)))
    const { PlayableCandidates } = await import("./playable-candidates")
    const orig = PlayableCandidates.prototype.resolve
    const secondary: unknown[] = []
    vi.spyOn(PlayableCandidates.prototype, "resolve").mockImplementation(async function (
      this: InstanceType<typeof PlayableCandidates>,
      names,
      o = {},
    ) {
      if (names.includes("Base0")) secondary.push(o.concurrency) // tail-first: the first refs are secondary
      return orig.call(this, names, o)
    })

    const result = await buildRecommendations(baseInput())
    await result.finish()

    expect(result.count).toBeGreaterThan(0)
    expect(secondary).toEqual([2])
  })
})

describe("buildRecommendations — exclusion rows read once per build (perf)", () => {
  it("a softened build reads listened rows once and still applies each run's threshold", async () => {
    const heard = Array.from({ length: 12 }, (_, i) => `Heard${i}`)
    seed({
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
      // play_count 7: over threshold 5 (run 1 → empty), under 10 (soften run passes).
      listened_artists: heard.map((n, i) => ({ id: `l${i}`, user_id: "u1", artist_id: null, lastfm_artist_name: n, play_count: 7 })),
    })
    lf.similars.set("SeedA", similarRefs(heard))

    const result = await buildRecommendations(baseInput())
    await result.finish()

    expect(cacheRows().length).toBeGreaterThan(0)
    expect(cacheRows().every((r) => r.source.startsWith("soften_play_threshold"))).toBe(true)
    const listenedReads = (h.fake as FakeSupabase).queries.filter((q) => q.table === "listened_artists" && q.op === "select")
    expect(listenedReads).toHaveLength(2) // exclusions + the far pool's genre read: once per build, not per run
  })
})

describe("buildRecommendations — bleed + far pools respect seeds and the genre cap", () => {
  it("a picked seed surfacing in the adjacent or far pool is never recommended back", async () => {
    seed({
      users: [{ id: "u1", selected_genres: ["indie-rock"] }],
      seed_artists: [{ user_id: "u1", name: "PickA" }],
    })
    lf.similars.set("PickA", similarRefs(Array.from({ length: 10 }, (_, i) => `Base${i}`)))
    // Every adjacent / far tag offers the picked seed (the user's own genre
    // yields nothing, so these names never become seeds themselves).
    lf.tags = (tag) => (tag === "indie-rock" ? [] : ["PickA", `Other-${tag}`])

    const result = await buildRecommendations(baseInput())
    await result.finish()

    const names = cacheRows().map((r) => r.artist_data?.name.toLowerCase())
    expect(cacheRows().some((r) => r.source === "adjacent_bleed")).toBe(true) // the pools did run
    expect(cacheRows().some((r) => r.source === "far_pool")).toBe(true)
    expect(names).not.toContain("picka")
  })

  it("the 25% cap holds after the bleed merge (bleed picks sharing one genre are swapped out)", async () => {
    seed({
      users: [{ id: "u1", selected_genres: ["indie-rock"] }],
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
    })
    // 30 base candidates, each its own genre; 12 bleed candidates all "dg".
    const baseNames = Array.from({ length: 30 }, (_, i) => `Base${i}`)
    lf.similars.set("SeedA", similarRefs(baseNames))
    baseNames.forEach((n, i) => lf.enrichment.set(n.toLowerCase(), { genres: [`g${i}`], popularity: 30 }))
    const bleedNames = Array.from({ length: 12 }, (_, i) => `Dg${i}`)
    bleedNames.forEach((n) => lf.enrichment.set(n.toLowerCase(), { genres: ["dg"], popularity: 30 }))
    const { adjacentGenres } = await import("@/lib/genre/adjacency")
    for (const tag of adjacentGenres("indie-rock", "close")) tagArtists.set(tag, bleedNames)

    const result = await buildRecommendations(baseInput())
    await result.finish()

    const rows = cacheRows()
    expect(rows.some((r) => r.artist_data.genres[0] === "dg")).toBe(true)
    expect(rows.filter((r) => r.artist_data.genres[0] === "dg").length).toBeLessThanOrEqual(Math.ceil(rows.length * 0.25))
  })
})

describe("buildRecommendations — re-queued rows are not new (count)", () => {
  it("a build that only re-writes already-queued unseen rows counts 0 but does NOT soften (no cold-start); F-C still refreshes the row", async () => {
    const queuedId = "f0000000-0000-4000-8000-000000000031"
    const fiveDaysAgo = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString()
    const future = new Date(Date.now() + 86400_000).toISOString()
    seed({
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
      artists: [artistsRow(queuedId, "Queued")],
      recommendation_cache: [
        { id: "c1", user_id: "u1", artist_id: queuedId, seen_at: null, skip_at: null, created_at: fiveDaysAgo, expires_at: future },
      ],
    })
    lf.similars.set("SeedA", similarRefs(["Queued"]))

    const result = await buildRecommendations(baseInput())
    await result.finish()

    expect(result.count).toBe(0)
    // Neither soften step ran: only the user's seed (+ its 2nd hop) fanned out, no cold-start seeds.
    expect(lf.calls.similar).toEqual(["SeedA", "Queued"])
    const row = cacheRows().find((r) => r.artist_id === queuedId)!
    expect(row.seen_at).toBeNull()
    expect(new Date(row.created_at).getTime()).toBeGreaterThan(Date.now() - 3 * 24 * 60 * 60 * 1000)
  })
})

describe("buildRecommendations — listening history (#242)", () => {
  const fav = (name: string, o: object = {}) => ({ name, plays: 300, score: 300, genres: [], ...o })
  const taste = (...liked: object[]) => ({ at: "2026-12-20T00:00:00.000Z", count: liked.length, liked })
  const user = (o: object) => [{ id: "u1", selected_genres: [], lastfm_taste: null, statsfm_taste: null, ...o }]
  const similarTo = (seeds: string[], n = 8) => {
    for (const s of seeds) lf.similars.set(s, similarRefs(Array.from({ length: n }, (_, i) => `${s}-sim${i}`)))
  }
  const build = async () => {
    await (await buildRecommendations(baseInput())).finish()
    return cacheRows()
  }

  it("a user with nothing but history gets artists like the ones they play, and the card says so", async () => {
    seed({ users: user({ statsfm_taste: taste(fav("Fav1"), fav("Fav2")) }) })
    similarTo(["Fav1", "Fav2"])
    lf.similars.get("Fav1")!.push({ name: "Fav2", match: 0.5 })
    const rows = await build()
    expect(rows.length).toBeGreaterThan(5)
    for (const r of rows) {
      expect(r.why.played).toBe(true)
      expect(["Fav1", "Fav2"]).toContain(r.why.sourceArtists[0])
      expect(["Fav1", "Fav2"]).not.toContain(r.artist_data.name)
    }
  })

  it("history takes half the seeds and the user's own picks keep the rest", async () => {
    const favs = Array.from({ length: 30 }, (_, i) => `Fav${i}`)
    const picks = Array.from({ length: 12 }, (_, i) => `Pick${i}`)
    seed({ users: user({ lastfm_taste: taste(...favs.map((n) => fav(n))) }), seed_artists: picks.map((name) => ({ user_id: "u1", name })) })
    similarTo([...favs, ...picks], 2)
    const asked = vi.spyOn(lastfm, "similarArtists")
    await build()
    const seeds = new Set(asked.mock.calls.map(([n]) => n).filter((n) => !n.includes("-sim")))
    expect([...seeds].filter((n) => n.startsWith("Fav"))).toHaveLength(5)
    expect([...seeds].filter((n) => n.startsWith("Pick"))).toHaveLength(5)
  })

  it("old favourites start nothing while there are current ones and picks, and are still not recommended back", async () => {
    const old = Array.from({ length: 30 }, (_, i) => `Old${i}`)
    const fresh = Array.from({ length: 20 }, (_, i) => `New${i}`)
    const picks = Array.from({ length: 12 }, (_, i) => `Pick${i}`)
    seed({
      users: user({ lastfm_taste: taste(...old.map((n) => fav(n, { plays: 5000, score: 0 })), ...fresh.map((n) => fav(n, { score: 30 }))) }),
      seed_artists: picks.map((name) => ({ user_id: "u1", name })),
    })
    similarTo([...old, ...fresh, ...picks], 2)
    for (const s of [...fresh, ...picks]) lf.similars.get(s)!.push({ name: "Old0", match: 0.9 })
    const asked = vi.spyOn(lastfm, "similarArtists")
    const rows = await build()
    expect(rows.map((r) => r.artist_data.name)).not.toContain("Old0")
    const seeds = new Set(asked.mock.calls.map(([n]) => n).filter((n) => !n.includes("-sim")))
    // Old0 is looked up as a neighbour (the deep hop), not as a start.
    expect([...seeds].filter((n) => n.startsWith("Old") && n !== "Old0")).toEqual([])
    expect([...seeds].filter((n) => n.startsWith("New"))).toHaveLength(5)
  })

  it("someone who plays nothing now starts from their old favourites, not from genre charts", async () => {
    const old = Array.from({ length: 12 }, (_, i) => `Old${i}`)
    seed({ users: user({ lastfm_taste: taste(...old.map((n) => fav(n, { score: 0, genres: ["jazz"] }))) }) })
    lf.tags = () => Array.from({ length: 20 }, (_, i) => `Chart${i}`)
    similarTo(old, 2)
    const asked = vi.spyOn(lastfm, "similarArtists")
    await build()
    const seeds = new Set(asked.mock.calls.map(([n]) => n).filter((n) => !n.includes("-sim")))
    expect([...seeds].filter((n) => n.startsWith("Old"))).toHaveLength(10)
    expect([...seeds].filter((n) => n.startsWith("Chart"))).toEqual([])
  })

  it("a cold start whose own names all fail getInfo but whose top-up writes cards is a Feed, not an outage", async () => {
    seed({ users: user({ statsfm_taste: taste(fav("Fav1")) }) })
    vi.spyOn(console, "error").mockImplementation(() => {})
    let toppingUp = false // the cold start's own names fail; the top-up's, asked after them, answer
    vi.spyOn(lf, "similarArtists").mockImplementation(async (name: string) => {
      if (name === "Fav1") throw new Error("lastfm getSimilar 500")
      if (name.includes("-")) return []
      return similarRefs(toppingUp ? [`${name}-t0`, `${name}-t1`] : [`${name}-x0`, `${name}-x1`])
    })
    const info = lf.artistInfo.bind(lf)
    vi.spyOn(lf, "artistInfo").mockImplementation(async (name, ...rest) => {
      if (/-x\d$/.test(name)) { toppingUp = true; throw new Error("lastfm getInfo 500") }
      return info(name, ...rest)
    })
    const result = await buildRecommendations(baseInput()) // nothing queued: the cold start runs
    await result.finish()
    expect(result.count).toBeGreaterThan(0)
    expect(result.sourceDown).toBeFalsy()
    expect(cacheRows().length).toBeGreaterThan(0)
    expect(cacheRows().every((r) => r.source.startsWith("soften_cold_start"))).toBe(true)
  })

  it("a favourite under another spelling is not recommended back", async () => {
    seed({ users: user({ statsfm_taste: taste(fav("Fav1"), fav("Tyler, The Creator")) }) })
    similarTo(["Fav1"])
    lf.similars.get("Fav1")!.push({ name: "Tyler the Creator", match: 0.5 })
    const rows = await build()
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.map((r) => r.artist_data.name)).not.toContain("Tyler the Creator")
  })

  it.each([[2, 0], [25, 23]])("one niche favourite with %i similar artists, %i of them known, still gets a full feed", async (similar, knownCount) => {
    seed({
      users: user({ statsfm_taste: taste(fav("Niche")) }),
      listened_artists: Array.from({ length: knownCount }, (_, i) => ({ id: `l${i}`, user_id: "u1", artist_id: null, lastfm_artist_name: `Niche-sim${i}`, play_count: 20 })),
    })
    similarTo(["Niche"], similar)
    const known = lf.similars.get("Niche")!
    vi.spyOn(lastfm, "similarArtists").mockImplementation(async (n) =>
      n === "Niche" ? known : n.includes("-sim") ? [] : similarRefs(Array.from({ length: 8 }, (_, i) => `${n}-sim${i}`)))
    const rows = await build()
    expect(rows.length).toBeGreaterThanOrEqual(20)
    expect(rows.filter((r) => r.why.played)).toHaveLength(2)
  })

  it("a thumbs-down outranks any play count", async () => {
    const id = "00000001-0000-4000-8000-000000000001"
    seed({
      users: user({ statsfm_taste: taste(fav("Hated", { plays: 9999 }), fav("Fav1")) }),
      artists: [artistsRow(id, "hated")],
      feedback: [{ id: "f1", user_id: "u1", artist_id: id, signal: "thumbs_down", deleted_at: null }],
    })
    similarTo(["Hated", "Fav1"])
    const rows = await build()
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every((r) => r.why.sourceArtists[0] === "Fav1")).toBe(true)
  })

  it.each([[true, 5], [false, 10]])("history=%s → at most %i of the feed from outside the user's usual", async (hasHistory, max) => {
    seed({
      users: user({ statsfm_taste: hasHistory ? taste(fav("Seed")) : null }),
      seed_artists: [{ user_id: "u1", name: "Seed" }, { user_id: "u1", name: "Seed2" }, { user_id: "u1", name: "Seed3" }],
    })
    similarTo(["Seed", "Seed2", "Seed3"], 14)
    lf.tags = (tag) => Array.from({ length: 40 }, (_, i) => `${tag}-far${i}`)
    const rows = await build()
    expect(rows.filter((r) => r.source === "far_pool")).toHaveLength(max)
  })
})

describe("buildRecommendations — failed seed reads (#249)", () => {
  const id = "00000001-0000-4000-8000-000000000001"

  it.each(["seed_artists", "users", "artists", "feedback", "saves"])("a %s read error fails the build, not a generic Feed", async (table) => {
    h.fake = createFakeSupabase(
      { feedback: [{ id: "f1", user_id: "u1", artist_id: id, signal: "thumbs_up", deleted_at: null }] },
      { fail: { [table]: "error" } },
    )
    await expect(buildRecommendations(baseInput())).rejects.toThrow(`${table} read failed`)
    expect(cacheRows()).toEqual([])
  })
})

describe("buildRecommendations — failed thumbs-down read (#284)", () => {
  it("fails the build instead of seeding from passed artists", async () => {
    const id = "00000001-0000-4000-8000-000000000001"
    h.fake = createFakeSupabase(
      { feedback: [{ id: "f1", user_id: "u1", artist_id: id, signal: "thumbs_down", deleted_at: null }] },
      { fail: { feedback: (rows) => rows.some((r) => r.signal === "thumbs_down") } },
    )
    await expect(buildRecommendations(baseInput())).rejects.toThrow("feedback read failed")
    expect(cacheRows()).toEqual([])
  })
})

describe("buildRecommendations — likes, saves and genres as starting artists (#245, #246)", () => {
  const id = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000001`
  const picks = (n: number) => Array.from({ length: n }, (_, i) => ({ user_id: "u1", name: `Pick${i}` }))
  const save = (n: number) => ({ id: `s${n}`, user_id: "u1", artist_id: id(n) })
  const rate = (n: number, signal: string) => ({ id: `f${n}`, user_id: "u1", artist_id: id(n), signal, deleted_at: null })
  /** The starting artists one build asked Last.fm about. */
  const seedsOf = async (tables: Tables, similar = 4) => {
    seed(tables)
    const asked = vi.spyOn(lastfm, "similarArtists").mockImplementation(async (n) => (n.includes("-sim") ? [] : similarRefs(Array.from({ length: similar }, (_, i) => `${n}-sim${i}`))))
    await (await buildRecommendations(baseInput())).finish()
    return [...new Set(asked.mock.calls.map(([n]) => n).filter((n) => !n.includes("-sim")))]
  }

  it("with plenty of picks, a like, a save and a chosen genre each still start the Feed", async () => {
    tagArtists.set("techno", ["Genre0", "Genre1", "Genre2"])
    const seeds = await seedsOf({
      users: [{ id: "u1", selected_genres: ["techno"] }],
      seed_artists: picks(30),
      artists: [artistsRow(id(1), "LikedOne"), artistsRow(id(2), "SavedOne")],
      feedback: [rate(1, "thumbs_up")],
      saves: [save(2)],
    })
    expect(seeds).toHaveLength(10)
    expect(seeds).toEqual(expect.arrayContaining(["LikedOne", "SavedOne"]))
    expect(seeds.filter((n) => n.startsWith("Genre"))).toHaveLength(1)
  })

  it("a saved artist that was passed on does not start the Feed", async () => {
    const seeds = await seedsOf({
      seed_artists: picks(3),
      artists: [artistsRow(id(1), "Regretted")],
      feedback: [rate(1, "thumbs_down")],
      saves: [save(1)],
    })
    expect(seeds).toEqual(expect.arrayContaining(["Pick0", "Pick1", "Pick2"]))
    expect(seeds).not.toContain("Regretted")
  })

  it("the genre place goes to a chosen genre, not one filled in from history", async () => {
    tagArtists.set("techno", ["Chosen0"])
    tagArtists.set("jazz", Array.from({ length: 20 }, (_, i) => `Filled${i}`))
    const liked = Array.from({ length: 10 }, (_, i) => ({ name: `Fav${i}`, plays: 300, score: 300, genres: ["jazz"] }))
    const seeds = await seedsOf({
      users: [{ id: "u1", selected_genres: ["techno"], lastfm_taste: { at: "2026-12-20T00:00:00.000Z", count: 10, liked } }],
      seed_artists: picks(30),
    })
    expect(seeds).toContain("Chosen0")
    expect(seeds.filter((n) => n.startsWith("Filled"))).toEqual([])
  })

  it("a thumbs-down also blocks a save or genre artist stored under another id", async () => {
    tagArtists.set("techno", ["Dup", "Genre0"])
    const seeds = await seedsOf({
      users: [{ id: "u1", selected_genres: ["techno"] }],
      seed_artists: picks(3),
      artists: [artistsRow(id(1), "Dup"), artistsRow(id(2), "Dup")],
      feedback: [rate(2, "thumbs_down")],
      saves: [save(1)],
    })
    expect(seeds).toContain("Genre0")
    expect(seeds).not.toContain("Dup")
  })

  // 50 is what Last.fm returns: one well-known save fills the candidate pool on its own.
  it.each([4, 50])("one save with %i similar artists and nothing else still starts from curated artists too", async (similar) => {
    const seeds = await seedsOf({ artists: [artistsRow(id(1), "SavedOne")], saves: [save(1)] }, similar)
    expect(seeds[0]).toBe("SavedOne")
    expect(seeds).toHaveLength(6)
  })
})

// ── #290: a known artist never appears inside a joint credit ────────────────
describe("buildRecommendations — joint credits (#290)", () => {
  it("never writes a credit led by a known artist, and still fills the feed", async () => {
    const fresh = Array.from({ length: 30 }, (_, i) => `Fresh${i}`)
    seed({
      seed_artists: [{ user_id: "u1", name: "SeedA" }],
      listened_artists: [{ id: "l1", user_id: "u1", artist_id: null, lastfm_artist_name: "Jorge Rivera-Herrans", play_count: 99 }],
    })
    // Tail-first round robin: the credits come last in the list so they are the first picked.
    lf.similars.set("SeedA", similarRefs([
      ...fresh,
      "Jorge Rivera-Herrans & Cast of EPIC: The Musical",
      "Jorge Rivera-Herrans, TROY & Cast of EPIC: The Musical",
    ]))

    const result = await buildRecommendations(baseInput())
    await result.finish()

    const names = cacheRows().map((r) => String(r.artist_data?.name))
    expect(names.filter((n) => n.startsWith("Jorge Rivera-Herrans"))).toEqual([])
    expect(names.length).toBeGreaterThanOrEqual(20)
  })
})

describe("buildRecommendations — joint credits of a picked artist (#290)", () => {
  it("never writes a credit led by an artist the user picked, with no listening history", async () => {
    const fresh = Array.from({ length: 30 }, (_, i) => `Fresh${i}`)
    seed({ seed_artists: [{ user_id: "u1", name: "Jorge Rivera-Herrans" }, { user_id: "u1", name: "SeedA" }] })
    lf.similars.set("SeedA", similarRefs([
      ...fresh,
      "Jorge Rivera-Herrans & Cast of EPIC: The Musical",
      "Jorge Rivera-Herrans, TROY & Cast of EPIC: The Musical",
    ]))
    lf.similars.set("Jorge Rivera-Herrans", similarRefs(fresh.slice(0, 5)))

    const result = await buildRecommendations(baseInput())
    await result.finish()

    const names = cacheRows().map((r) => String(r.artist_data?.name))
    expect(names.filter((n) => n.startsWith("Jorge Rivera-Herrans"))).toEqual([])
    expect(names.length).toBeGreaterThanOrEqual(20)
  })
})

describe("buildRecommendations — second pass skips written artists", () => {
  it("never offers an artist this run already wrote for another confirm", async () => {
    seed({ seed_artists: [{ user_id: "u1", name: "SeedA" }] })
    const names = (p: string) => Array.from({ length: 36 }, (_, i) => `${p}${i}`)
    lf.similars.set("SeedA", similarRefs([...names("Again"), ...names("Base")])) // tail first: Again* is the secondary pool
    const { PlayableCandidates } = await import("./playable-candidates")
    const resolve = PlayableCandidates.prototype.resolve
    let primary: Artist[] = []
    vi.spyOn(PlayableCandidates.prototype, "resolve").mockImplementation(async function (this: InstanceType<typeof PlayableCandidates>, asked, o = {}) {
      const out = await resolve.call(this, asked, o)
      if (asked.includes("Base0")) primary = [...out.artists.values()]
      // Every secondary name is another spelling of a primary artist.
      else if (asked.includes("Again0")) [...out.artists.keys()].forEach((name, i) => out.artists.set(name, primary[i]))
      return out
    })
    const confirm = vi.spyOn(PlayableCandidates.prototype, "confirm")
    await (await buildRecommendations(baseInput())).finish()
    const offered = confirm.mock.calls.at(-1)![0].map((s) => s.artist.id)
    const written = cacheRows().filter((r) => r.source === "multi_source").map((r) => r.artist_id as string)
    expect([offered.length, written.length]).toEqual([16, 20])
    expect(offered.filter((id) => written.includes(id))).toEqual([])
  })
})
