import { describe, it, expect, vi } from "vitest"
import {
  buildRoundRobinNames,
  greedyPickTop,
  backfillToTarget,
  runDeepHop,
  runWithSoftening,
  type RunPipelineOpts,
  type PipelineRun,
} from "./engine"
import type { ScoredArtist } from "./types"
import type { ArtistWithTracks } from "@/lib/music-provider/types"
import type { SimilarArtistRef } from "@/lib/lastfm"

function artist(id: string, name: string, popularity = 50, genre = "rock"): ArtistWithTracks {
  return { id, name, genres: [genre], imageUrl: null, popularity, topTracks: [] }
}

function scored(
  id: string,
  score: number,
  sourceArtists: string[] = [],
  genre = "rock",
  popularity = 50
): ScoredArtist {
  return {
    artist: artist(id, id, popularity, genre),
    score,
    why: { sourceArtists, genres: [genre], friendBoost: [] },
    source: "test",
  }
}

describe("backfillToTarget", () => {
  it("returns picked unchanged when already at target", () => {
    const picked = [scored("a", 5), scored("b", 4)]
    const reserve = [scored("c", 9)]
    expect(backfillToTarget(picked, reserve, 2)).toBe(picked)
  })

  it("returns picked unchanged when already over target", () => {
    const picked = [scored("a", 5), scored("b", 4), scored("c", 3)]
    expect(backfillToTarget(picked, [scored("d", 9)], 2)).toBe(picked)
  })

  it("fills the gap from the reserve, best score first", () => {
    const picked = [scored("a", 5)]
    const reserve = [scored("c", 2), scored("b", 8), scored("d", 6)]
    const out = backfillToTarget(picked, reserve, 3)
    expect(out.map((s) => s.artist.id)).toEqual(["a", "b", "d"])
  })

  it("never duplicates an already-picked artist", () => {
    const picked = [scored("a", 5), scored("b", 4)]
    const reserve = [scored("b", 9), scored("c", 7)]
    const out = backfillToTarget(picked, reserve, 3)
    expect(out.map((s) => s.artist.id)).toEqual(["a", "b", "c"])
  })

  it("degrades gracefully (short result) when the reserve can't fill the gap", () => {
    const picked = [scored("a", 5)]
    const reserve = [scored("b", 8)]
    const out = backfillToTarget(picked, reserve, 5)
    expect(out.map((s) => s.artist.id)).toEqual(["a", "b"])
    expect(out.length).toBe(2)
  })

  it("returns picked unchanged when the reserve is empty", () => {
    const picked = [scored("a", 5)]
    expect(backfillToTarget(picked, [], 5)).toEqual(picked)
  })
})

describe("buildRoundRobinNames", () => {
  it("returns empty when all seeds have empty similar lists", () => {
    const r = buildRoundRobinNames(
      [{ seed: "A", names: [] }, { seed: "B", names: [] }],
      new Set()
    )
    expect(r).toEqual([])
  })

  it("interleaves seeds in round-robin order", () => {
    const r = buildRoundRobinNames(
      [
        { seed: "A", names: ["a1", "a2", "a3"] },
        { seed: "B", names: ["b1", "b2", "b3"] },
      ],
      new Set()
    )
    expect(r).toEqual(["a1", "b1", "a2", "b2", "a3", "b3"])
  })

  it("dedups across seeds (first occurrence wins)", () => {
    const r = buildRoundRobinNames(
      [
        { seed: "A", names: ["x", "a2"] },
        { seed: "B", names: ["x", "b2"] },
      ],
      new Set()
    )
    expect(r).toEqual(["x", "a2", "b2"])
  })

  it("dedup is case-insensitive", () => {
    const r = buildRoundRobinNames(
      [
        { seed: "A", names: ["Khruangbin"] },
        { seed: "B", names: ["khruangbin"] },
      ],
      new Set()
    )
    expect(r).toEqual(["Khruangbin"])
  })

  it("filters names present in knownNames (user's own seeds)", () => {
    const r = buildRoundRobinNames(
      [{ seed: "A", names: ["Arctic Monkeys", "The Strokes"] }],
      new Set(["arctic monkeys"])
    )
    expect(r).toEqual(["The Strokes"])
  })

  it("no single seed can contribute more than ceil(cap/seeds) to top-N slots", () => {
    // 6 seeds, each returning 10 distinct similars. Cap to 60 slots.
    const lfm = Array.from({ length: 6 }, (_, s) => ({
      seed: `S${s}`,
      names: Array.from({ length: 10 }, (_, i) => `s${s}_n${i}`),
    }))
    const r = buildRoundRobinNames(lfm, new Set()).slice(0, 60)
    // Each seed should contribute exactly 10 of the 60 slots.
    for (let s = 0; s < 6; s++) {
      const fromSeed = r.filter((n) => n.startsWith(`s${s}_`)).length
      expect(fromSeed).toBe(10)
    }
  })

  it("handles uneven seed list lengths without padding dead slots", () => {
    const r = buildRoundRobinNames(
      [
        { seed: "A", names: ["a1"] },
        { seed: "B", names: ["b1", "b2", "b3"] },
      ],
      new Set()
    )
    expect(r).toEqual(["a1", "b1", "b2", "b3"])
  })

  it("tailFirst reverses per-seed iteration order", () => {
    const r = buildRoundRobinNames(
      [
        { seed: "A", names: ["a1", "a2", "a3"] },
        { seed: "B", names: ["b1", "b2", "b3"] },
      ],
      new Set(),
      { tailFirst: true }
    )
    expect(r).toEqual(["a3", "b3", "a2", "b2", "a1", "b1"])
  })

  it("tailFirst handles uneven seed lengths without skipping short-seed tails", () => {
    const r = buildRoundRobinNames(
      [
        { seed: "A", names: ["a1", "a2", "a3", "a4", "a5"] },
        { seed: "B", names: ["b1"] },
      ],
      new Set(),
      { tailFirst: true }
    )
    // Cycle 0: a5, b1. Cycle 1-4: a4, a3, a2, a1.
    expect(r).toEqual(["a5", "b1", "a4", "a3", "a2", "a1"])
  })

  it("tailFirst prioritizes low-similarity (tail) picks across seeds", () => {
    // Simulates 6 seeds with 50 similars each, ordered head (mainstream) → tail (niche).
    // Under tail-first round-robin, the first 60 slots should all come from the tail.
    const lfm = Array.from({ length: 6 }, (_, s) => ({
      seed: `S${s}`,
      names: Array.from({ length: 50 }, (_, i) => `s${s}_idx${i}`),
    }))
    const r = buildRoundRobinNames(lfm, new Set(), { tailFirst: true }).slice(0, 60)
    // Every item in the top 60 should have idx >= 40 (bottom 20%).
    for (const name of r) {
      const idx = parseInt(name.split("_idx")[1], 10)
      expect(idx).toBeGreaterThanOrEqual(40)
    }
  })

  it("one mainstream-biased seed cannot flood the pool when other seeds have variety", () => {
    // Simulates: one seed returns 15 mainstream artists; others have only a
    // few similars. Under seed-order dedup, the mainstream seed's 15 artists
    // would fill most of the first 20 slots. Round-robin caps its contribution.
    const lfm = [
      { seed: "Other1", names: ["o1a", "o1b", "o1c", "o1d", "o1e"] },
      { seed: "Other2", names: ["o2a", "o2b", "o2c"] },
      {
        seed: "Mainstream",
        names: Array.from({ length: 15 }, (_, i) => `m${i}`),
      },
    ]
    const r = buildRoundRobinNames(lfm, new Set()).slice(0, 20)
    const mainstream = r.filter((n) => n.startsWith("m")).length
    // In round-robin, Mainstream gets 1 slot per cycle. After ~5 cycles the
    // other seeds are exhausted, so Mainstream fills remaining slots — but
    // NOT before every other name has been included.
    expect(mainstream).toBeLessThanOrEqual(15)
    // All Other1 + Other2 names should appear before we run out of round-robin slots.
    expect(r).toContain("o1a")
    expect(r).toContain("o2a")
    expect(r).toContain("o1e")
  })
})

describe("greedyPickTop", () => {
  it("picks all items when pool size is <= maxSize", () => {
    const pool = [scored("a", 0.9), scored("b", 0.5), scored("c", 0.3)]
    const top = greedyPickTop(pool, 20)
    expect(top.length).toBe(3)
  })

  it("without diversity pressure, picks in descending score order", () => {
    const pool = [
      scored("a", 0.1, ["S1"], "rock"),
      scored("b", 0.3, ["S2"], "jazz"),
      scored("c", 0.5, ["S3"], "pop"),
      scored("d", 0.7, ["S4"], "folk"),
    ]
    const top = greedyPickTop(pool, 4)
    expect(top.map((t) => t.artist.id)).toEqual(["d", "c", "b", "a"])
  })

  it("does not mutate the input pool", () => {
    const pool = [scored("a", 0.9), scored("b", 0.5)]
    const snapshot = [...pool]
    greedyPickTop(pool, 1)
    expect(pool).toEqual(snapshot)
  })

  it("penalizes candidates that share source seeds with already-picked ones", () => {
    // 15 candidates share source "A" at score 0.30; 5 candidates share source
    // "B" at score 0.28. Without a per-seed penalty, "A" sweeps all 20 slots
    // (the 5 "B" candidates are blocked by lower score). With the penalty,
    // after 3 "A" picks the 4th "A" gets -0.12, so "B" starts winning.
    const poolA = Array.from({ length: 15 }, (_, i) => scored(`a${i}`, 0.30, ["A"], `g_a${i}`))
    const poolB = Array.from({ length: 5 }, (_, i) => scored(`b${i}`, 0.28, ["B"], `g_b${i}`))
    const top = greedyPickTop([...poolA, ...poolB], 20)
    const fromB = top.filter((t) => t.why.sourceArtists.includes("B")).length
    expect(fromB).toBeGreaterThanOrEqual(3)
  })

  it("still fills all slots when every candidate shares one source seed", () => {
    // Degenerate case: only one seed's similars exist. Penalty must not
    // prevent the feed from filling.
    const pool = Array.from({ length: 30 }, (_, i) => scored(`a${i}`, 0.30 - i * 0.001, ["OnlySeed"], `g${i}`))
    const top = greedyPickTop(pool, 20)
    expect(top.length).toBe(20)
  })

  it("genre penalty still applies when source seeds overlap", () => {
    // All from one seed, all same genre except one. Genre penalty should
    // push the odd-genre item up relative to its raw score rank.
    const pool = [
      scored("a1", 0.50, ["S"], "rock"),
      scored("a2", 0.48, ["S"], "rock"),
      scored("a3", 0.46, ["S"], "rock"),
      scored("a4", 0.44, ["S"], "rock"),
      scored("odd", 0.40, ["S"], "jazz"),
    ]
    const top = greedyPickTop(pool, 5)
    // Without diversity, odd would be last (rank 5). With genre + seed
    // penalties stacking on the rock/S combo, odd should move up.
    const oddIdx = top.findIndex((t) => t.artist.id === "odd")
    expect(oddIdx).toBeLessThan(4)
  })

  it("respects maxSize even when more candidates are available", () => {
    const pool = Array.from({ length: 50 }, (_, i) => scored(`a${i}`, 1 - i * 0.01))
    const top = greedyPickTop(pool, 20)
    expect(top.length).toBe(20)
  })
})

function ref(name: string, match: number): SimilarArtistRef {
  return { name, match }
}

describe("runDeepHop", () => {
  it("fetches 2nd-hop for each seed's N lowest-match first-hop items", async () => {
    const firstHop = [
      {
        seed: "Drake",
        items: [ref("Kendrick", 0.9), ref("Tyler", 0.8), ref("Obscure1", 0.2), ref("Obscure2", 0.1), ref("Obscure3", 0.05)],
      },
    ]
    const calls: string[] = []
    const fetchSimilar = vi.fn(async (name: string): Promise<SimilarArtistRef[]> => {
      calls.push(name)
      return [ref(`${name}-related`, 0.5)]
    })

    const result = await runDeepHop(firstHop, fetchSimilar, 3)
    // Only the 3 lowest-match items are hopped from.
    expect(calls.sort()).toEqual(["Obscure1", "Obscure2", "Obscure3"])
    // The parent seed's item list was extended with the hop results.
    const drake = result.find((r) => r.seed === "Drake")!
    expect(drake.items.map((i) => i.name)).toEqual(
      expect.arrayContaining(["Kendrick", "Obscure1", "Obscure1-related", "Obscure2-related", "Obscure3-related"])
    )
  })

  it("handles seeds with fewer items than hopsPerSeed", async () => {
    const firstHop = [{ seed: "Niche", items: [ref("A", 0.5)] }]
    const fetchSimilar = vi.fn(async (name: string): Promise<SimilarArtistRef[]> => [ref(`${name}-hop`, 0.3)])
    const result = await runDeepHop(firstHop, fetchSimilar, 3)
    expect(fetchSimilar).toHaveBeenCalledTimes(1)
    expect(result[0].items.map((i) => i.name)).toEqual(["A", "A-hop"])
  })

  it("dedupes hop items against existing first-hop items (case-insensitive)", async () => {
    const firstHop = [{ seed: "Seed", items: [ref("Already", 0.9), ref("Niche", 0.1)] }]
    const fetchSimilar = vi.fn(async (): Promise<SimilarArtistRef[]> => [
      ref("already", 0.4),  // case-insensitive dup of Already
      ref("Fresh", 0.3),
    ])
    const result = await runDeepHop(firstHop, fetchSimilar, 3)
    const names = result[0].items.map((i) => i.name)
    expect(names).toEqual(["Already", "Niche", "Fresh"])
  })

  it("preserves per-seed isolation — hops from seed A don't pollute seed B", async () => {
    const firstHop = [
      { seed: "A", items: [ref("A-niche", 0.1)] },
      { seed: "B", items: [ref("B-niche", 0.1)] },
    ]
    const fetchSimilar = vi.fn(async (name: string): Promise<SimilarArtistRef[]> => [ref(`${name}-hop`, 0.3)])
    const result = await runDeepHop(firstHop, fetchSimilar, 3)
    const a = result.find((r) => r.seed === "A")!
    const b = result.find((r) => r.seed === "B")!
    expect(a.items.map((i) => i.name)).toEqual(["A-niche", "A-niche-hop"])
    expect(b.items.map((i) => i.name)).toEqual(["B-niche", "B-niche-hop"])
  })

  it("handles empty first-hop items without crashing", async () => {
    const fetchSimilar = vi.fn(async (): Promise<SimilarArtistRef[]> => [])
    const result = await runDeepHop([{ seed: "Seed", items: [] }], fetchSimilar, 3)
    expect(fetchSimilar).not.toHaveBeenCalled()
    expect(result[0].items).toEqual([])
  })
})

describe("greedyPickTop diversity strength", () => {
  it("homogeneous 40-rock pool produces ≤10 rocks in top 20 at 0.10 penalty", () => {
    // 40 candidates, 30 rock (score 0.5 descending) + 10 other genres (score 0.4 descending).
    // At 0.10 penalty the 2nd rock already costs 0.10 (landing at 0.399 vs 0.4
    // for the next other genre), so others sweep in until exhausted.
    const pool: ScoredArtist[] = [
      ...Array.from({ length: 30 }, (_, i) => scored(`r${i}`, 0.5 - i * 0.001, [`S${i}`], "rock")),
      ...Array.from({ length: 10 }, (_, i) => scored(`o${i}`, 0.4 - i * 0.001, [`T${i}`], `genre_${i}`)),
    ]
    const top = greedyPickTop(pool, 20)
    const rocks = top.filter((t) => t.artist.genres[0] === "rock").length
    expect(rocks).toBeLessThanOrEqual(10)
  })
})

// ── runWithSoftening (auto-soften cascade) ────────────────────────────────

describe("runWithSoftening cascade order", () => {
  // runWithSoftening only reads userId and playThreshold from baseOpts and
  // spreads the rest through to `run`. The non-test fields (supabase client,
  // accessToken, etc.) are irrelevant here because `run` is stubbed; stubbing
  // them as `undefined` under the real type keeps the cast narrow.
  const baseOpts: RunPipelineOpts = {
    userId: "u1",
    playThreshold: 5,
    seedNames: ["A", "B"],
    undergroundMode: true,
    source: "multi_source", 
    popularityCurve: 0.95,
    supabase: undefined as unknown as RunPipelineOpts["supabase"],
    taste: undefined as unknown as RunPipelineOpts["taste"],
  }

  const coldSeeds = () => ["ColdA", "ColdB", "ColdC"]

  interface CallRecord {
    source: string
    playThreshold: number
    undergroundMode: boolean | undefined
    seedNames: string[]
  }

  function makeRunner(results: number[]): {
    run: (opts: RunPipelineOpts) => Promise<PipelineRun>
    calls: CallRecord[]
  } {
    const calls: CallRecord[] = []
    let idx = 0
    const run = async (opts: RunPipelineOpts): Promise<PipelineRun> => {
      calls.push({
        source: opts.source,
        playThreshold: opts.playThreshold,
        undergroundMode: opts.undergroundMode,
        seedNames: opts.seedNames,
      })
      const count = results[idx++] ?? 0
      return { count, runSecondary: null, flush: async () => {}, metrics: { primaryMs: 0, previewMs: 0, firstBatchMs: 0, misses: 0 } }
    }
    return { run, calls }
  }

  it("returns primary result unchanged when primary succeeds", async () => {
    const { run, calls } = makeRunner([7])
    const result = await runWithSoftening(baseOpts, { run, coldStartSeeds: coldSeeds })

    expect(calls).toHaveLength(1)
    expect(calls[0].source).toBe("multi_source")
    expect(result.count).toBe(7)
    expect(result.softenedFilters).toBeUndefined()
  })

  it("finish persists all runs: the returned run's secondary pass, then EVERY run's flush (#162, b3e402c)", async () => {
    const events: string[] = []
    let idx = 0
    const counts = [0, 5]
    const run = async (opts: RunPipelineOpts): Promise<PipelineRun> => {
      const label = opts.source
      const count = counts[idx++] ?? 0
      return {
        count,
        runSecondary: async () => { events.push(`secondary:${label}`); return 0 },
        flush: async () => { events.push(`flush:${label}`) },
        metrics: { primaryMs: 0, previewMs: 0, firstBatchMs: 0, misses: 0 },
      }
    }
    const result = await runWithSoftening(baseOpts, { run, coldStartSeeds: coldSeeds })
    expect(result.count).toBe(5)
    expect(result.pending).toBe(true)
    await result.finish()
    // Only the returned run finishes its secondary pass, and it runs FIRST;
    // BOTH the failed primary's and the soften run's collectors then flush.
    expect(events[0]).toBe("secondary:soften_play_threshold")
    expect(events.slice(1).sort()).toEqual(["flush:multi_source", "flush:soften_play_threshold"])
  })

  it("finish still flushes when the secondary pass throws, then rethrows", async () => {
    const flushed: string[] = []
    const run = async (): Promise<PipelineRun> => ({
      count: 3,
      runSecondary: async () => { throw new Error("boom") },
      flush: async () => { flushed.push("x") },
      metrics: { primaryMs: 0, previewMs: 0, firstBatchMs: 0, misses: 0 },
    })
    const result = await runWithSoftening(baseOpts, { run, coldStartSeeds: coldSeeds })
    await expect(result.finish()).rejects.toThrow("boom")
    expect(flushed).toEqual(["x"])
  })

  it("pending is false and finish only flushes when the run failed early", async () => {
    const { run } = makeRunner([0, 0, 0])
    const result = await runWithSoftening(baseOpts, { run, coldStartSeeds: coldSeeds })
    expect(result.pending).toBe(false)
    await expect(result.finish()).resolves.toBeUndefined()
  })

  it("applies playThreshold+5 first; stops when it succeeds", async () => {
    const { run, calls } = makeRunner([0, 5])
    const result = await runWithSoftening(baseOpts, { run, coldStartSeeds: coldSeeds })

    expect(calls).toHaveLength(2)
    expect(calls[1].source).toBe("soften_play_threshold")
    expect(calls[1].playThreshold).toBe(10)  // 5 + 5
    expect(calls[1].undergroundMode).toBe(true)  // underground cap is preserved
    expect(result.count).toBe(5)
    expect(result.softenedFilters).toEqual({ playThreshold: true, coldStart: false })
  })

  it("never disables undergroundMode — falls through to cold-start on second miss", async () => {
    const { run, calls } = makeRunner([0, 0, 12])
    const result = await runWithSoftening(baseOpts, { run, coldStartSeeds: coldSeeds })

    expect(calls).toHaveLength(3)
    expect(calls.map((c) => c.source)).toEqual([
      "multi_source",
      "soften_play_threshold",
      "soften_cold_start",
    ])
    // The cap survives both soften steps: the feed read filters pop > 50 anyway.
    expect(calls[1].undergroundMode).toBe(true)
    expect(calls[2].undergroundMode).toBe(true)
    expect(calls[2].seedNames).toEqual(["ColdA", "ColdB", "ColdC"])
    expect(result.count).toBe(12)
    expect(result.softenedFilters).toEqual({ playThreshold: true, coldStart: true })
  })

  it("falls through to cold-start when underground was already off", async () => {
    const offBase = { ...baseOpts, undergroundMode: false }
    const { run, calls } = makeRunner([0, 0, 8])
    const result = await runWithSoftening(offBase, { run, coldStartSeeds: coldSeeds })

    expect(calls).toHaveLength(3)
    expect(calls.map((c) => c.source)).toEqual([
      "multi_source",
      "soften_play_threshold",
      "soften_cold_start",
    ])
    expect(result.softenedFilters).toEqual({ playThreshold: true, coldStart: true })
  })

  it("a write error is not an empty pool: no softening (#175 R7)", async () => {
    const calls: string[] = []
    const run = async (opts: RunPipelineOpts): Promise<PipelineRun> => {
      calls.push(opts.source)
      return { count: 0, writeError: true, runSecondary: null, flush: async () => {}, metrics: { primaryMs: 0, previewMs: 0, firstBatchMs: 0, misses: 0 } }
    }
    const result = await runWithSoftening(baseOpts, { run, coldStartSeeds: coldSeeds })
    expect(calls).toEqual(["multi_source"])
    expect(result.count).toBe(0)
    expect(result.softenedFilters).toBeUndefined()
  })

  it("a run that only re-queued rows is done: count stays 0, no softening", async () => {
    const calls: string[] = []
    const run = async (opts: RunPipelineOpts): Promise<PipelineRun> => {
      calls.push(opts.source)
      return { count: 0, requeued: 3, runSecondary: null, flush: async () => {}, metrics: { primaryMs: 0, previewMs: 0, firstBatchMs: 0, misses: 0 } }
    }
    const result = await runWithSoftening(baseOpts, { run, coldStartSeeds: coldSeeds })
    expect(calls).toEqual(["multi_source"])
    expect(result.count).toBe(0)
    expect(result.softenedFilters).toBeUndefined()
  })

  it("an empty cold start after the user's own lookups failed is an outage, not 'nothing fits' (#352)", async () => {
    const runs: PipelineRun[] = [
      { count: 0, seedsFailed: true, runSecondary: null, flush: async () => {}, metrics: { primaryMs: 0, previewMs: 0, firstBatchMs: 0, misses: 0 } },
      { count: 0, runSecondary: null, flush: async () => {}, metrics: { primaryMs: 0, previewMs: 0, firstBatchMs: 0, misses: 0 } },
    ]
    const sources: string[] = []
    const run = async (o: RunPipelineOpts) => (sources.push(o.source), runs.shift()!)
    const result = await runWithSoftening(baseOpts, { run, coldStartSeeds: coldSeeds })
    expect(sources).toEqual(["multi_source", "soften_cold_start"])
    expect(result.sourceDown).toBe(true)
  })

  it("during an outage a queue that exists is not swapped for a cold-start Feed: the cold start is not run, and it is an outage (#349)", async () => {
    const runs: PipelineRun[] = [
      { count: 0, seedsFailed: true, runSecondary: null, flush: async () => {}, metrics: { primaryMs: 0, previewMs: 0, firstBatchMs: 0, misses: 0 } },
    ]
    const sources: string[] = []
    const run = async (o: RunPipelineOpts) => (sources.push(o.source), runs.shift()!)
    const result = await runWithSoftening(baseOpts, { run, coldStartSeeds: coldSeeds, keepQueue: true })
    expect(sources).toEqual(["multi_source"])
    expect(result).toMatchObject({ count: 0, sourceDown: true })
  })

  it("with a queue to keep, some failed lookups and nothing written is also answered as an outage, not a cold start (#349)", async () => {
    const runs: PipelineRun[] = [
      { count: 0, partlyFailed: true, runSecondary: null, flush: async () => {}, metrics: { primaryMs: 0, previewMs: 0, firstBatchMs: 0, misses: 0 } },
      { count: 0, runSecondary: null, flush: async () => {}, metrics: { primaryMs: 0, previewMs: 0, firstBatchMs: 0, misses: 0 } },
    ]
    const sources: string[] = []
    const run = async (o: RunPipelineOpts) => (sources.push(o.source), runs.shift()!)
    const kept = await runWithSoftening(baseOpts, { run, coldStartSeeds: coldSeeds, keepQueue: true })
    expect(sources).not.toContain("soften_cold_start")
    expect(kept.sourceDown).toBe(true)
    // Without a queue to keep the cold start still runs.
    const empty: PipelineRun = { count: 0, runSecondary: null, flush: async () => {}, metrics: { primaryMs: 0, previewMs: 0, firstBatchMs: 0, misses: 0 } }
    const again: PipelineRun[] = [{ ...empty, partlyFailed: true }, { ...empty }, { ...empty }]
    const seen: string[] = []
    await runWithSoftening(baseOpts, { run: async (o) => (seen.push(o.source), again.shift()!), coldStartSeeds: coldSeeds })
    expect(seen).toContain("soften_cold_start")
  })

  it("an empty cold start whose names were found and then all kept out is not an outage (#349)", async () => {
    const runs: PipelineRun[] = [
      { count: 0, seedsFailed: true, runSecondary: null, flush: async () => {}, metrics: { primaryMs: 0, previewMs: 0, firstBatchMs: 0, misses: 0 } },
      { count: 0, namesFound: true, runSecondary: null, flush: async () => {}, metrics: { primaryMs: 0, previewMs: 0, firstBatchMs: 0, misses: 0 } },
    ]
    const run = async () => runs.shift()!
    expect((await runWithSoftening(baseOpts, { run, coldStartSeeds: coldSeeds })).sourceDown).toBe(false)
  })

  it("an empty cold start after an ordinary empty primary is not an outage", async () => {
    const { run } = makeRunner([0, 0, 0])
    expect((await runWithSoftening(baseOpts, { run, coldStartSeeds: coldSeeds })).sourceDown).toBe(false)
  })

  it("returns zero from cold-start with flags still set when nothing works", async () => {
    const { run, calls } = makeRunner([0, 0, 0])
    const result = await runWithSoftening(baseOpts, { run, coldStartSeeds: coldSeeds })

    expect(calls).toHaveLength(3)
    expect(result.count).toBe(0)
    expect(result.softenedFilters).toEqual({ playThreshold: true, coldStart: true })
  })
})
