import type { Artist } from '@/lib/music-provider/types'
import { lastfm, type SimilarArtistRef } from '@/lib/lastfm'
import { createServiceClient } from '@/lib/supabase/server'
import { FeedQueue } from '@/lib/feed-queue'
import {
  UNDERGROUND_MAX_POPULARITY,
  type BuildResult,
  type RecommendationInput,
  type ScoredArtist,
} from './types'
import { PlayableCandidates, livePlayablePorts } from './playable-candidates'
import type { ResolveResult } from './resolve-candidates'
import { ArtistIdentity } from '@/lib/artist-identity'
import { ADAPTIVE_BROADEN_THRESHOLD, curatedArtists, readTasteSignals, seedCapFor, type Pool, type TasteSignals } from '@/lib/taste-signals'
import { splitResolvePools } from './resolve-pools'
import { fetchFarNames, type FarName } from './far-picks'
import { makeScorer } from './score'
import { startOutsidePicks } from './outside-picks'
import { withinBudget } from '@/lib/within-budget'
import { NO_TALLIES, isOutage, nextStep, type RunTallies } from './build-verdict'

const FEED_SIZE = 20
/** Picks this long keep their first three: the 25% cap then allows 3 cards of a genre, so it only swaps out later ones. */
export const LEAD_MIN_PICK = 9

/**
 * Resolver workers for the blocking resolves (primary, bleed, far). Every
 * lookup is a Last.fm getInfo behind the shared Last.fm gate (12 in flight,
 * 20/s, 200 burst — lib/lastfm/live.ts), the one pacing control. A Last.fm
 * throttle surfaces as a getInfo failure (uncached, name dropped).
 */
const RESOLVE_CONCURRENCY = 6
/**
 * The full-pick secondary resolve runs alongside the blocking bleed and far
 * resolves but is needed only in `runSecondary`. Two workers with no pause
 * keep it about as gentle as the old 4 workers with a 200 ms pause, so it
 * takes 2 of the gate's 12 slots, not 4, and the bleed keeps its budget.
 */
const SECONDARY_CONCURRENCY = 2

type SupabaseClient = ReturnType<typeof createServiceClient>

// ── Core pipeline ───────────────────────────────────────────────────────────

/**
 * Round-robin interleave across seed similar-lists so each seed contributes
 * equally to the primary candidate pool. Without this, map insertion order
 * equals seed order and a single mainstream-biased seed can flood the first
 * BLOCKING_RESOLVE_CAP slots with its whole similars list.
 *
 * With `tailFirst`, each seed's list is consumed from the END (lowest-match
 * items first). Last.fm orders similars by similarity, which correlates with
 * popularity/mainstream-ness, so tail items are less-obvious picks.
 */
export function buildRoundRobinNames(
  lfmResults: { seed: string; names: string[] }[],
  knownNames: Set<string>,
  opts: { tailFirst?: boolean } = {}
): string[] {
  const tailFirst = opts.tailFirst ?? false
  const out: string[] = []
  const seen = new Set<string>()
  const maxLen = Math.max(0, ...lfmResults.map((r) => r.names.length))
  for (let i = 0; i < maxLen; i++) {
    for (const { names } of lfmResults) {
      const idx = tailFirst ? names.length - 1 - i : i
      if (idx < 0 || idx >= names.length) continue
      const n = names[idx]
      if (!n) continue
      const key = n.toLowerCase()
      if (seen.has(key) || knownNames.has(key)) continue
      seen.add(key)
      out.push(n)
    }
  }
  return out
}

/**
 * Deep-discovery 2nd-hop walk. For each seed, takes its N lowest-match first-hop
 * similars (furthest from seed's typical neighborhood, likeliest to be niche) and
 * calls getSimilar on each. Merges 2nd-hop refs back under the parent seed so
 * round-robin and per-source-seed penalty semantics are preserved.
 */
export async function runDeepHop(
  firstHop: { seed: string; items: SimilarArtistRef[] }[],
  fetchSimilar: (name: string) => Promise<SimilarArtistRef[]>,
  hopsPerSeed = 3,
  /** Batch cache read-ahead for every hop name. Best-effort. */
  prefetch?: (names: string[]) => Promise<void>,
): Promise<{ seed: string; items: SimilarArtistRef[] }[]> {
  const bySeed = new Map<string, SimilarArtistRef[]>()
  for (const { seed, items } of firstHop) bySeed.set(seed, [...items])

  const hopsOf = (items: SimilarArtistRef[]) => [...items].sort((a, b) => a.match - b.match).slice(0, hopsPerSeed)
  await prefetch?.(firstHop.flatMap(({ items }) => hopsOf(items).map((i) => i.name))).catch(() => {})
  const tasks = firstHop.flatMap(({ seed, items }) =>
    hopsOf(items)
      .map(async (niche) => ({
        parentSeed: seed,
        hopItems: await fetchSimilar(niche.name),
      }))
  )
  // allSettled so one failed Last.fm lookup doesn't nuke the whole hop batch.
  const settled = await Promise.allSettled(tasks)
  const hops = settled
    .filter((r): r is PromiseFulfilledResult<{ parentSeed: string; hopItems: SimilarArtistRef[] }> => r.status === "fulfilled")
    .map((r) => r.value)

  for (const { parentSeed, hopItems } of hops) {
    const existing = bySeed.get(parentSeed)
    if (!existing) continue
    const seen = new Set(existing.map((i) => i.name.toLowerCase()))
    for (const hi of hopItems) {
      const key = hi.name.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      existing.push(hi)
    }
  }

  return [...bySeed.entries()].map(([seed, items]) => ({ seed, items }))
}

/**
 * Greedy pick with soft per-genre AND per-source-seed diversity penalties.
 * Soft penalties bias the ranking; the hard 25% cluster cap runs downstream
 * (see applyClusterCap call in buildRecommendations) as a final guarantee.
 */
export function greedyPickTop(
  pool: ScoredArtist[],
  maxSize = 20,
  genreWeight = 0.10,
  sourceWeight = 0.08
): ScoredArtist[] {
  const working = [...pool]
  const top: ScoredArtist[] = []
  const genreCounts = new Map<string, number>()
  const sourceSeedCounts = new Map<string, number>()
  while (top.length < maxSize && working.length > 0) {
    let bestIdx = 0
    let bestAdjusted = -Infinity
    for (let i = 0; i < working.length; i++) {
      const primary = working[i].artist.genres[0] ?? 'unknown'
      const gCount = genreCounts.get(primary) ?? 0
      const srcPenalty = working[i].why.sourceArtists.reduce(
        (acc, s) => acc + (sourceSeedCounts.get(s) ?? 0) * sourceWeight,
        0
      )
      const adjusted = working[i].score - gCount * genreWeight - srcPenalty
      if (adjusted > bestAdjusted) {
        bestAdjusted = adjusted
        bestIdx = i
      }
    }
    const picked = working.splice(bestIdx, 1)[0]
    const primary = picked.artist.genres[0] ?? 'unknown'
    genreCounts.set(primary, (genreCounts.get(primary) ?? 0) + 1)
    for (const s of picked.why.sourceArtists) {
      sourceSeedCounts.set(s, (sourceSeedCounts.get(s) ?? 0) + 1)
    }
    top.push(picked)
  }
  return top
}

/**
 * Top up a short picked list to `target` from a reserve pool, best-score first,
 * skipping artists already picked. Pure: the engine builds `reserve` from the
 * (gated, not yet preview-confirmed) secondary pool and calls this only when
 * the primary pick came up below target. Returns `picked` unchanged when
 * already at/over target or when the reserve can't fill the gap (short feed
 * degrades gracefully rather than erroring).
 */
export function backfillToTarget(
  picked: ScoredArtist[],
  reserve: ScoredArtist[],
  target: number
): ScoredArtist[] {
  if (picked.length >= target) return picked
  const have = new Set(picked.map((p) => p.artist.id))
  const candidates = reserve
    .filter((r) => !have.has(r.artist.id))
    .sort((a, b) => b.score - a.score)
  const out = [...picked]
  for (const r of candidates) {
    if (out.length >= target) break
    if (have.has(r.artist.id)) continue
    have.add(r.artist.id)
    out.push(r)
  }
  return out
}

export interface RunPipelineOpts {
  seedNames: string[]
  /** The user's onboarding seed artists: never recommended back, even past the seed cap. */
  pinnedSeeds?: string[]
  /** Artists the user plays a lot: never recommended back, named as "you play" on cards, and they shrink the exploration budget. */
  playedNames?: string[]
  /** What the build knows about the user, shared by every soften run. */
  taste: TasteSignals
  /** Extra seeds for when the user's own lead to fewer artists than one feed holds. */
  topUpSeeds?: () => string[]
  userId: string
  playThreshold: number
  popularityCurve: number
  supabase: SupabaseClient
  source: string
  undergroundMode?: boolean
  userGenres?: string[]
  /**
   * The doorway shared by every run of one build (#175 F-E): a discarded
   * soften run's secondary resolve keeps going in the background, and two
   * instances racing over the same names each mint a row.
   */
  identity?: ArtistIdentity
  /**
   * The far pool (#205): started once per build in
   * parallel with the first-hop similarity fetch and shared by soften runs.
   * Never rejects. `ms` = the fetch's own wall-clock.
   */
  farNames?: Promise<{ names: FarName[]; ms: number }>
  /** When the far fetch started (Date.now()), so a timed-out run can still report `farMs`. */
  farStartedAt?: number
}

/**
 * One pipeline run, before composition into the public BuildResult: the
 * tier-1 result plus its two halves of background work, kept apart because
 * softening flushes EVERY run's confirms but finishes only the returned run.
 */
export interface PipelineRun {
  /** What the run counted, read by the build verdict (./build-verdict.ts). `written` is the tier-1 count. */
  tallies: RunTallies
  metrics: BuildResult['metrics']
  /** Tier-2 + secondary confirm/write; null when the run failed early. `stop`: abort ends it before its next write. */
  runSecondary: ((stop?: AbortSignal) => Promise<number>) | null
  /** Stop the run's own background lookups (far, adjacent, secondary): another run took its place. */
  discard?: () => void
  /** Persist this run's confirm outcomes. Never throws. */
  flush: () => Promise<void>
}

async function runPipeline(o: RunPipelineOpts): Promise<PipelineRun> {
  const {
    seedNames, pinnedSeeds = [], playedNames = [], taste, userId, playThreshold, popularityCurve, supabase,
    source, undergroundMode, userGenres = [],
  } = o

  // ONE pipeline (and so ONE outcome collector, #162) per run. Every resolve
  // (primary, secondary, bleed) shares its doorway; every confirm tier (tier-1
  // blocking, tier-2 deferred, secondary) records outcomes into it, flushed
  // once by finish() (in after()) so a single batch-upsert covers all three phases.
  const candidates = new PlayableCandidates(supabase, livePlayablePorts(), o.identity)
  const flush = () => candidates.flush()
  // A zero-top run is discarded by softening: abort its far/bleed resolves so
  // they stop competing with the next run for the Last.fm gate and the DB.
  const discard = new AbortController()
  const signal = discard.signal

  const widenSeedCap = userGenres.length >= ADAPTIVE_BROADEN_THRESHOLD
  const seedCap = seedCapFor(userGenres)
  const capSeedNames = seedNames.slice(0, seedCap)
  // Filled in stage by stage; an early exit leaves the later stages at 0.
  const tallies: RunTallies = { ...NO_TALLIES, coldStart: source.endsWith('cold_start'), seeds: capSeedNames.length }
  console.log(
    `[engine] seeds-post-shuffle source=${source} seedCap=${seedCap} ` +
    `seeds=${JSON.stringify(capSeedNames)} userGenres=${userGenres.length}`
  )

  // Who may be shown (lib/taste-signals/gate.ts), applied BEFORE confirm so no iTunes call is
  // spent on an artist the writer would discard. Depends only on the user and
  // the starting artists, so it loads alongside the Last.fm hops; awaited where first needed.
  const exclusionsStart = Date.now()
  let exclusionsMs = 0
  const gatePromise = taste.gate({ playThreshold, starting: capSeedNames }).then((g) => {
    exclusionsMs = Date.now() - exclusionsStart
    return g
  })
  void gatePromise.catch(() => {}) // an early-failing run never awaits it

  const similarStart = Date.now()
  let similarFailed = 0
  // A failed lookup is asked once more; one that fails again counts toward an outage instead of reading as "no similar artists" (#349).
  const similarOfSeed = (name: string) => lastfm.similarArtists(name).catch(() => lastfm.similarArtists(name)).catch((err) => {
    similarFailed++
    console.error(`[engine] similar_fail seed="${name}" err=${err instanceof Error ? err.message : err}`)
    return []
  })
  const similarOf = async (seeds: string[]) => {
    await lastfm.prefetch('similar', seeds) // one cache SELECT for every seed
    const firstHop = await Promise.all(
      seeds.map(async (name) => ({
        seed: name,
        items: await similarOfSeed(name),
      }))
    )
    return runDeepHop(firstHop, (n) => lastfm.similarArtists(n), 3, (names) => lastfm.prefetch('similar', names))
  }
  const lfmRefResults = await similarOf(capSeedNames)
  const similarMs = Date.now() - similarStart
  // After the hops, so its lookups don't take their places in the Last.fm gate.
  const passCutPromise = taste.passCut()

  const namesOf = (results: typeof lfmRefResults) => results.map(({ seed, items }) => ({
    seed,
    names: items.map((i) => i.name),
  }))
  const lfmResults = namesOf(lfmRefResults)

  // Leaves out the starting artists themselves (among similar artists the gate doesn't: T16, #313) and keeps known
  // names from taking lookup places.
  const knownNames = new Set([...capSeedNames, ...pinnedSeeds, ...playedNames].map((n) => n.toLowerCase()))
  const played = new Set(playedNames.map((n) => n.toLowerCase()))
  // Provenance keyed by the SAME lowercase key buildRoundRobinNames dedupes on
  // (#175 F20): "Boards of Canada" (seed A) and "Boards Of Canada" (seed B)
  // are one candidate, so both seeds must be credited. Read via seedsOf().
  const nameToSeeds = new Map<string, string[]>()
  const creditSeeds = (results: typeof lfmResults) => {
    for (const { seed, names } of results) {
      for (const name of names) {
        const key = name.toLowerCase()
        if (knownNames.has(key)) continue
        const seeds = nameToSeeds.get(key)
        if (!seeds) nameToSeeds.set(key, [seed])
        else if (!seeds.includes(seed)) seeds.push(seed)
      }
    }
  }
  creditSeeds(lfmResults)
  const seedsOf = (name: string) => nameToSeeds.get(name.toLowerCase()) ?? []

  const allNames = buildRoundRobinNames(lfmResults, knownNames, { tailFirst: true })
  const { blocking: uniqueNames, secondary: secondaryNames } = splitResolvePools(allNames)
  const lfmTotal = lfmResults.reduce((sum, r) => sum + r.names.length, 0)
  // Before the top-up's lookups, which ask other seeds.
  tallies.seedsFailed = similarFailed
  tallies.names = lfmTotal

  if (uniqueNames.length === 0) {
    console.error(`[engine] FAIL no_unique seeds=${capSeedNames.length} lfm=${lfmTotal} similarFailed=${similarFailed} source=${source}`)
    return { tallies, runSecondary: null, flush, metrics: { primaryMs: 0, previewMs: 0, firstBatchMs: 0, misses: 0, similarMs } }
  }

  const gate = await gatePromise
  // Distinct ids hidden as listened (baseline counted per id, not per name).
  const filtListenedIds = new Set<string>()
  /** The gate + underground cap. */
  const feedKeeps = (artist: Artist, pool: Pool, countListened = false): boolean => {
    const why = gate(artist, pool)
    if (why) {
      if (countListened && why === 'listened') filtListenedIds.add(artist.id)
      return false
    }
    if (undergroundMode && (artist.popularity ?? 0) > UNDERGROUND_MAX_POPULARITY) return false
    return true
  }

  // The far and adjacent pools start now, alongside the primary resolve (lib/recommendation/outside-picks.ts).
  const outsidePicks = startOutsidePicks({
    source,
    userGenres,
    adaptiveBroadening: widenSeedCap,
    withHistory: playedNames.length > 0,
    popularityCurve,
    undergroundMode,
    farNames: o.farNames,
    farStartedAt: o.farStartedAt,
    primaryNames: uniqueNames,
    resolve: async (names, pool) =>
      (await candidates.resolve(names, {
        // The far pool's keep is the full feed rule; the bleed applies the underground cap at the merge.
        keep: pool === 'far' ? (a) => feedKeeps(a, 'far') : (a) => !gate(a, 'bleed'),
        concurrency: RESOLVE_CONCURRENCY,
        signal,
      })).artists,
    fetchTagArtists: (tag) => lastfm.tagTopArtists(tag),
  })

  let previewMs = 0
  const primaryStart = Date.now()
  // Resolve → gate → rehydrate: warm artists arrive at preview-confirmation
  // already confirmed (no iTunes call); cold ones fall through to iTunes/Spotify.
  const resolvePrimary = (names: string[]) => candidates.resolve(names, {
    keep: (a) => feedKeeps(a, 'similar', true),
    concurrency: RESOLVE_CONCURRENCY,
  })
  const primary = await resolvePrimary(uniqueNames)
  const resolved = primary.stats
  tallies.lookups = uniqueNames.length
  tallies.lookupsFailed = resolved.lookupFail
  tallies.found = resolved.resolved.size
  // One or two niche favourites can lead to a handful of artists, most of them already known (#242).
  if (o.topUpSeeds && primary.artists.size + secondaryNames.length < FEED_SIZE) {
    const extraSeeds = o.topUpSeeds()
    const extra = namesOf(await similarOf(extraSeeds))
    creditSeeds(extra)
    const skip = new Set([...knownNames, ...extraSeeds, ...uniqueNames, ...secondaryNames].map((n) => n.toLowerCase()))
    const { blocking } = splitResolvePools(buildRoundRobinNames(extra, skip, { tailFirst: true }))
    for (const [name, artist] of (await resolvePrimary(blocking)).artists) primary.artists.set(name, artist)
    console.log(`[engine] seeds_topped_up userId=${userId} extra=${JSON.stringify(extraSeeds)}`)
  }
  const primaryMs = Date.now() - primaryStart

  console.log(`[cache-search] hit=${resolved.cacheHits} miss=${resolved.cacheMisses} total=${uniqueNames.length}`)

  // Distinct resolved identities, pre-gate (the `cands` log field).
  const candsCount = new Set([...resolved.resolved.values()].map((a) => a.id)).size
  const candidateMap = new Map<string, { artist: Artist; seedArtists: string[] }>()
  for (const [name, artist] of primary.artists) {
    const seedArtists = seedsOf(name)
    if (candidateMap.has(artist.id)) {
      const existing = candidateMap.get(artist.id)!
      for (const s of seedArtists) {
        if (!existing.seedArtists.includes(s)) existing.seedArtists.push(s)
      }
    } else {
      candidateMap.set(artist.id, { artist, seedArtists })
    }
  }
  const filteredCandidates = [...candidateMap.values()]

  const passCut = await passCutPromise

  const scoreCandidate = makeScorer({ popularityCurve, undergroundMode, passCut, played })

  const scored: ScoredArtist[] = filteredCandidates.map(({ artist, seedArtists }) =>
    scoreCandidate(artist, seedArtists, source)
  )

  scored.sort((a, b) => b.score - a.score)

  const pool = scored.slice(0, 40)
  const poolGenreDist = new Map<string, number>()
  for (const s of pool) {
    const g = s.artist.genres[0] ?? "unknown"
    poolGenreDist.set(g, (poolGenreDist.get(g) ?? 0) + 1)
  }
  console.log(
    `[engine] top40-genre-dist source=${source} ` +
    JSON.stringify([...poolGenreDist.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10))
  )

  const TARGET = 20
  // One full round of the 5-wide iTunes gate: a 6th card would double the preview wait.
  const FIRST_BATCH_TARGET = 5
  /** Show the feed with this many rather than wait for the slowest lookups; the rest follow in tier 2. */
  const FIRST_BATCH_ENOUGH = 3
  const baseTop = greedyPickTop(pool, TARGET)
  tallies.picked = baseTop.length

  if (baseTop.length === 0) {
    console.error(
      `[engine] FAIL zero_top seeds=${capSeedNames.length} lfm=${lfmTotal} ` +
      `uniq=${uniqueNames.length} ok=${resolved.searchOk} fail=${resolved.searchFail} ` +
      `filtListened=${filtListenedIds.size} cands=${candsCount} source=${source}`
    )
    discard.abort()
    // A failed mint is the database failing, not an outage of the provider, and fails the build (#349).
    if (resolved.resolved.size === 0 && resolved.mintFail > 0) throw new Error(`artist rows could not be written (${resolved.mintFail} mints failed)`)
    return { tallies, runSecondary: null, flush, metrics: { primaryMs: Date.now() - primaryStart, previewMs, firstBatchMs: 0, misses: resolved.cacheMisses, similarMs, exclusionsMs } }
  }

  // The secondary resolve starts once the run has a pick (a zero-top run never
  // pays for it), so it doesn't compete with the primary resolve for the
  // Last.fm gate. A full pick only needs it in `runSecondary` (from `after()`),
  // so it runs gently (SECONDARY_CONCURRENCY). A short pick needs it sooner (the
  // feed is thin, and one under the first batch even awaits it below), so it
  // gets the blocking tuning and overlaps the bleed wait. Gated + rehydrated by the same pipeline, so the
  // backfill reserve and the secondary tier both arrive filtered and warm.
  const short = baseTop.length < TARGET
  const secondaryResolvePromise = secondaryNames.length === 0
    ? null
    : candidates.resolve(secondaryNames, {
        keep: (a) => feedKeeps(a, 'similar'),
        concurrency: short ? RESOLVE_CONCURRENCY : SECONDARY_CONCURRENCY,
        signal,
      }).catch((err): Awaited<ReturnType<typeof candidates.resolve>> => {
        // A failed secondary resolve must neither go unhandled (a zero-top run never awaits it) nor
        // take the cards already confirmed down with it (#284).
        console.error(`[engine] secondary_resolve_fail source=${source} err=${err instanceof Error ? err.message : err}`)
        return { artists: new Map(), stats: { resolved: new Map() } as ResolveResult }
      })

  // The list the previews are confirmed from: the pick, then the rest of the pool. The outside picks can hold it up.
  const orderPicks = async (): Promise<ScoredArtist[]> => {
    let top = await outsidePicks.pick(baseTop, pool, passCut)

    // Backfill (#135). The exclusion gate and failed lookups can leave a
    // thin-signal user's pick below TARGET. The secondary pool is already
    // resolving (same gate) and fills the feed in the background. Only a pick too
    // thin for the first batch waits for it here and tops up from its best candidates.
    if (top.length < FIRST_BATCH_TARGET && secondaryResolvePromise) {
      const sec = await secondaryResolvePromise
      const pickedIds = new Set(top.map((t) => t.artist.id))
      const reserve: ScoredArtist[] = []
      for (const [name, art] of sec.artists) {
        if (pickedIds.has(art.id)) continue
        reserve.push(scoreCandidate(art, seedsOf(name), `${source}_backfill`))
      }
      const before = top.length
      top = backfillToTarget(top, reserve, TARGET)
      if (top.length > before) {
        console.log(`[engine] backfill source=${source} from=${before} to=${top.length} reserve=${reserve.length}`)
      }
    }

    const inTop = new Set(top.map((t) => t.artist.id))
    return [...top, ...pool.filter((s) => !inTop.has(s.artist.id))] // the tail is already score-sorted
  }

  // Two-phase confirm+write (#144):
  //   Tier 1 (blocking): confirm FIRST_BATCH_TARGET, write, return fast.
  //   Tier 2 (deferred): finish primary to TARGET, then secondary pool — all in after().
  // Every artist written in ANY phase is confirmed-playable (comes through confirmToTarget).

  // Opened here: the writer fixes the run's clock, which every row it writes carries.
  const queue = new FeedQueue(supabase, userId).writer(source)
  /** Everything handed to the writer, in every tier; `queue.has` says which of it landed. */
  const attempted: ScoredArtist[] = []

  // ── Tier 1 (blocking): confirm FIRST_BATCH_TARGET artists, write, return fast ──
  const firstBatchStart = Date.now()
  const orderedPromise = orderPicks()
  void orderedPromise.catch(() => {}) // tier 2 awaits it too, and reports a failure
  let firstBatch: ScoredArtist[] = []
  let ordered = baseTop.length < LEAD_MIN_PICK ? await orderedPromise : await withinBudget(orderedPromise, 0)
  if (!ordered) {
    // An outside pool is late. The outside picks and the 25% cap never move the first three of a pick this long, so
    // those are confirmed meanwhile, and shown without the pools when all three play (#163).
    const lead = await Promise.race([
      candidates.confirm(baseTop.slice(0, FIRST_BATCH_ENOUGH), FIRST_BATCH_ENOUGH),
      orderedPromise.then(() => null),
    ])
    if (lead?.kept.length === FIRST_BATCH_ENOUGH) firstBatch = lead.kept
    else ordered = await orderedPromise
  }
  if (ordered) firstBatch = (await candidates.confirm(ordered, FIRST_BATCH_TARGET, FIRST_BATCH_ENOUGH)).kept
  const firstBatchMs = Date.now() - firstBatchStart
  previewMs = firstBatchMs // time the user waited for first paint, outside pools included
  tallies.previews = candidates.sourceLookups
  tallies.previewsFailed = candidates.sourceFailures
  tallies.confirmed = firstBatch.length

  attempted.push(...firstBatch)
  const tier1Written = await queue.write(firstBatch)
  // Tier 1 only: taken before the background tiers run.
  tallies.written = tier1Written
  tallies.requeued = queue.requeued
  tallies.writeFailed = queue.failed

  console.log(
    `[engine] tier1 seeds=${capSeedNames.length} lfm=${lfmTotal} uniq=${uniqueNames.length} ` +
    `ok=${resolved.searchOk} fail=${resolved.searchFail} filtListened=${filtListenedIds.size} ` +
    `cands=${candsCount} firstBatch=${firstBatch.length} early=${ordered ? 0 : 1} written=${tier1Written} source=${source}`
  )

  // ── Background continuation: tier-2 (finish primary to TARGET) + secondary pool ──
  // runSecondary (below) is the run's background half; finish() (called by after() in
  // the route) runs it, then flushes. It:
  //   1. Waits for the pick when tier 1 did not, then confirms the rest of `ordered`, up to (TARGET - firstBatch.length) more artists.
  //   2. Writes those (the writer leaves out what this run already wrote).
  //   3. Resolves + confirms + writes the secondary pool (unchanged from before).
  //   4. Only if the Feed is still short: tries the far and adjacent artists that got no place, within the build's slots.
  // Steps 1-3 are `confirmPools`.
  const confirmPools = async (): Promise<number> => {
    let backgroundWritten = 0
    if (signal.aborted) return 0
    const ordered = await orderedPromise

    // ── Tier 2: finish primary to TARGET ──
    const tier2Need = TARGET - firstBatch.length
    const shown = new Set(firstBatch.map((s) => s.artist.id))
    const rest = ordered.filter((s) => !shown.has(s.artist.id))
    if (tier2Need > 0 && rest.length > 0) {
      const { kept: tier2Batch } = await candidates.confirm(rest, tier2Need, tier2Need, signal)
      if (tier2Batch.length > 0 && !signal.aborted) {
        attempted.push(...tier2Batch)
        const written = await queue.write(tier2Batch)
        backgroundWritten += written
        console.log(
          `[engine] tier2 source=${source} confirmed=${tier2Batch.length} written=${written}`
        )
      }
    }

    // ── Secondary pool ──
    if (secondaryResolvePromise === null) return backgroundWritten

    // Already fetched in parallel with primary — just await the result.
    const secondaryResolved = await secondaryResolvePromise
    if (signal.aborted) return backgroundWritten

    const secondaryCandidates: Array<{ artist: Artist; seedArtists: string[] }> = []
    for (const [name, artist] of secondaryResolved.artists) {
      if (queue.has(artist.id)) continue
      const seedArtists = seedsOf(name)
      secondaryCandidates.push({ artist, seedArtists })
    }

    if (secondaryCandidates.length === 0) {
      console.log(`[engine] secondary_empty source=${source}`)
      return backgroundWritten
    }

    const secondaryScored: ScoredArtist[] = secondaryCandidates.map(({ artist, seedArtists }) =>
      scoreCandidate(artist, seedArtists, `${source}_secondary`)
    )

    secondaryScored.sort((a, b) => b.score - a.score)

    // Confirm only up to TARGET secondary candidates before writing.
    const { kept: secConfirmed } = await candidates.confirm(secondaryScored, TARGET, TARGET, signal)

    if (signal.aborted) return backgroundWritten
    if (secConfirmed.length > 0) {
      attempted.push(...secConfirmed)
      const secWritten = await queue.write(secConfirmed)
      backgroundWritten += secWritten
      console.log(
        `[engine] secondary-OK source=${source} names=${secondaryNames.length} ` +
        `resolved=${secondaryResolved.stats.resolved.size} written=${secWritten}`
      )
    } else {
      console.log(`[engine] secondary_all_in_cooldown source=${source}`)
    }

    return backgroundWritten
  }

  // Only when every tier left the Feed short: outside picks that found no preview are replaced (#302).
  const runSecondary = async (stop?: AbortSignal): Promise<number> => {
    // The caller's stop also ends this run's own lookups; a run discarded by softening is aborted the same way.
    if (stop?.aborted) discard.abort()
    else stop?.addEventListener('abort', () => discard.abort(), { once: true })
    const written = await confirmPools()
    if (signal.aborted) return written
    const { need, tried } = await outsidePicks.late({
      ordered: await orderedPromise,
      wrote: attempted.filter((s) => queue.has(s.artist.id)),
      room: TARGET - tier1Written - written - queue.requeued,
      target: TARGET,
      written: (id) => queue.has(id),
    })
    if (need <= 0 || tried.length === 0) return written
    const { kept } = await candidates.confirm(tried, need, need, signal)
    if (signal.aborted) return written
    const reserveWritten = await queue.write(kept)
    console.log(`[engine] reserve source=${source} need=${need} tried=${tried.length} confirmed=${kept.length} written=${reserveWritten}`)
    return written + reserveWritten
  }

  return {
    tallies,
    runSecondary,
    discard: () => discard.abort(),
    flush,
    metrics: {
      primaryMs,
      previewMs,
      firstBatchMs,
      misses: resolved.cacheMisses,
      ...outsidePicks.metrics(),
      similarMs,
      exclusionsMs,
    },
  }
}

// ── Main entry point ────────────────────────────────────────────────────────

/**
 * Runs the cascade for when the primary pipeline returns count=0. Which step comes next, and whether the build is an
 * outage, is the build verdict's (./build-verdict.ts `nextStep`); this runs the steps.
 *
 * Order:
 *   1. Retry with playThreshold + 5 (in-memory re-filter) — users with
 *      heavy listening history often have everything filtered out.
 *   2. Cold-start fallback — no candidates at all, seed from curated list.
 *
 * The undergroundMode cap is a hard promise: softening never disables it
 * (the feed read re-applies it anyway, so an over-cap row would never show).
 * If no pop≤50 candidates survive, the feed goes short.
 *
 * Pure in the sense that all effects flow through the injected `run` and
 * `coldStartSeeds` deps, making the cascade order deterministically testable.
 */
export interface SoftenDeps {
  run: (opts: RunPipelineOpts) => Promise<PipelineRun>
  coldStartSeeds: () => string[]
  /** A queue is there that this build would replace: an outage must not swap it for a cold-start Feed (#349). */
  keepQueue?: boolean
  /** Unrated cards are waiting in it: a lesser failure keeps it unchanged rather than run the cold start. */
  waiting?: boolean
}

/**
 * Compose the public result. `finish` = the returned run's secondary pass,
 * then EVERY run's flush (each run has its own collector; a softened retry
 * must not discard the earlier runs' confirmed previews — #162, b3e402c).
 */
function composeResult(final: PipelineRun, runs: PipelineRun[], sourceDown: boolean): BuildResult {
  return {
    count: final.tallies.written,
    requeued: final.tallies.requeued,
    sourceDown,
    metrics: final.metrics,
    pending: final.runSecondary != null,
    finish: async (signal) => {
      try {
        await final.runSecondary?.(signal)
      } finally {
        await Promise.all(runs.map((r) => r.flush()))
      }
    },
  }
}

export async function runWithSoftening(
  baseOpts: RunPipelineOpts,
  deps: SoftenDeps
): Promise<BuildResult> {
  const runs: PipelineRun[] = [await deps.run(baseOpts)]
  const originalPlayThreshold = baseOpts.playThreshold

  for (;;) {
    const step = nextStep(runs.map((r) => r.tallies), { keepQueue: !!deps.keepQueue, waiting: deps.waiting })
    const last = runs[runs.length - 1]
    if (step === 'done' || step === 'outage') {
      if (step === 'outage') console.error(`[engine] source_down userId=${baseOpts.userId} runs=${runs.length} tallies=${JSON.stringify(last.tallies)}`)
      return composeResult(last, runs, isOutage(step))
    }
    last.discard?.()
    if (step === 'withhold' || step === 'keep') {
      // Lookups failed: a cold-start Feed would replace their queue with strangers. An outage only for "withhold".
      console.error(`[engine] cold_start_${step === 'keep' ? 'kept_queue' : 'withheld'} userId=${baseOpts.userId} tallies=${JSON.stringify(runs.map((r) => r.tallies))}`)
      // Every run was discarded by now (runs[0] before any soften run), so nothing of runs[0] runs on: not pending.
      return { ...composeResult(runs[0], runs, isOutage(step)), pending: false, ...(step === 'keep' ? { kept: true } : {}) }
    }
    if (step === 'soften') {
      console.log(`[engine] soften_play_threshold userId=${baseOpts.userId} from=${originalPlayThreshold} to=${originalPlayThreshold + 5}`)
      runs.push(await deps.run({ ...baseOpts, playThreshold: originalPlayThreshold + 5, source: 'soften_play_threshold' }))
    } else {
      console.log(`[engine] soften_cold_start userId=${baseOpts.userId}`)
      runs.push(await deps.run({
        ...baseOpts,
        seedNames: deps.coldStartSeeds(),
        playThreshold: originalPlayThreshold + 5,
        source: 'soften_cold_start',
        userGenres: [],
      }))
    }
  }
}

/**
 * Runs the recommendation pipeline with auto-soften on empty pool.
 *
 * See `runWithSoftening` for the cascade logic.
 */
export async function buildRecommendations(input: RecommendationInput): Promise<BuildResult> {
  const { userId, playThreshold, popularityCurve, undergroundMode } = input
  const supabase = createServiceClient()

  const taste = readTasteSignals(supabase, userId)
  const gatherStart = Date.now()
  const start = await taste.start()
  const gatherMs = Date.now() - gatherStart
  const withGather = (r: BuildResult): BuildResult => ({ ...r, metrics: { ...r.metrics, gatherMs } })
  const identity = new ArtistIdentity(supabase)
  const farStartedAt = Date.now()
  const farNames = startFarFetch(taste, userId, start.genres)

  const makeBaseOpts = (overrides: Partial<RunPipelineOpts>): RunPipelineOpts => ({
    seedNames: start.names,
    pinnedSeeds: start.picks,
    playedNames: start.favourites,
    taste,
    topUpSeeds: start.favourites.length > 0 ? () => curatedArtists(start.passed) : undefined,
    userId,
    playThreshold,
    popularityCurve,
    supabase,
    source: 'multi_source',
    undergroundMode,
    userGenres: start.genres,
    identity,
    farNames,
    farStartedAt,
    ...overrides,
  })

  if (start.names.length > 0) {
    console.log(
      `[engine] start userId=${userId} seeds=${start.names.length} userGenres=${start.genres.length}`
    )
    return withGather(await runWithSoftening(makeBaseOpts({}), {
      run: runPipeline,
      coldStartSeeds: () => curatedArtists(start.passed),
      keepQueue: input.keepQueue,
      waiting: input.cardsWaiting,
    }))
  }

  const noStart = nextStep([], { keepQueue: !!input.keepQueue, waiting: input.cardsWaiting, tags: start.tags })
  if (noStart !== 'cold start') {
    // Last.fm failed genre tags and nothing else seeds: a generic cold-start Feed would replace the queue they have (#352, #349).
    console.error(`[engine] FAIL tags_down userId=${userId} genres=${start.genres.length} failed=${start.tags.failed}/${start.tags.asked}`)
    const none: PipelineRun = { tallies: NO_TALLIES, runSecondary: null, flush: async () => {}, metrics: { primaryMs: 0, previewMs: 0, firstBatchMs: 0, misses: 0, similarMs: 0 } }
    return withGather({ ...composeResult(none, [none], isOutage(noStart)), ...(noStart === 'keep' ? { kept: true } : {}) })
  }

  console.log(`[engine] cold_start userId=${userId}`)
  const coldSeeds = curatedArtists(start.passed)
  const run = await runPipeline(makeBaseOpts({ seedNames: coldSeeds, source: 'cold_start', userGenres: [] }))
  return withGather(composeResult(run, [run], isOutage(nextStep([run.tallies], { keepQueue: !!input.keepQueue }))))
}

/**
 * Kick off the far-pool fetch (listened genres → ≤FAR_TAG_CALLS Last.fm tag
 * lookups). Returned un-awaited so it overlaps the first-hop similarity
 * fetch. A fresh seed per build varies the tags batch to batch. Never rejects.
 */
function startFarFetch(taste: TasteSignals, userId: string, userGenres: string[]) {
  const start = Date.now()
  return taste.touchedGenres()
    .then((listened) =>
      fetchFarNames({
        selectedGenres: userGenres,
        listened,
        seed: (Math.random() * 2 ** 32) >>> 0,
        fetchTagArtists: (tag, limit) => lastfm.tagTopArtists(tag, limit),
      }),
    )
    .catch((err) => {
      console.error(`[engine] far_fetch_fail userId=${userId} err=${err instanceof Error ? err.message : err}`)
      return [] as FarName[]
    })
    .then((names) => {
      const ms = Date.now() - start
      console.log(`[engine] far-fetch userId=${userId} names=${names.length} ms=${ms}`)
      return { names, ms }
    })
}
