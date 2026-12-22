import type { Artist } from '@/lib/music-provider/types'
import { lastfm, type SimilarArtistRef } from '@/lib/lastfm'
import { createServiceClient } from '@/lib/supabase/server'
import { FeedQueue } from '@/lib/feed-queue'
import {
  UNDERGROUND_MAX_POPULARITY,
  type BuildResult,
  type RecommendationInput,
  type ScoredArtist,
  type SoftenedFilters,
} from './types'
import { PlayableCandidates, livePlayablePorts } from './playable-candidates'
import type { ResolveResult } from './resolve-candidates'
import { ArtistIdentity } from '@/lib/artist-identity'
import { ADAPTIVE_BROADEN_THRESHOLD, curatedArtists, readTasteSignals, seedCapFor, type Pool, type TasteSignals } from '@/lib/taste-signals'
import { splitResolvePools } from './resolve-pools'
import { fetchFarNames, type FarName } from './far-picks'
import { makeScorer } from './score'
import { startOutsidePicks } from './outside-picks'

const FEED_SIZE = 20

/**
 * Resolver workers for the blocking resolves (primary, bleed, far). Every
 * lookup is a Last.fm getInfo behind the shared Last.fm gate (12 in flight,
 * 20/s, 200 burst — lib/lastfm/limit.ts), the one pacing control. A Last.fm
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
  count: number
  metrics: BuildResult['metrics']
  /** Tier-2 + secondary confirm/write; null when the run failed early. `stop`: abort ends it before its next write. */
  runSecondary: ((stop?: AbortSignal) => Promise<number>) | null
  /** Stop the run's own background lookups (far, adjacent, secondary): another run took its place. */
  discard?: () => void
  /**
   * Re-running the same seeds can only fail the same way: every seed's similar-artists lookup failed, or the
   * names they gave could not be looked up at all. Softening goes straight to the cold-start seeds.
   */
  seedsFailed?: boolean
  /** A zero-card run that did find names (they were all kept out): the lookups worked, so an empty result is not an outage (#349). */
  namesFound?: boolean
  /** Some of this zero-card run's lookups failed (not all of them): a hint that a source is struggling, which `keepQueue` heeds (#349). */
  partlyFailed?: boolean
  /** Persist this run's confirm outcomes. Never throws. */
  flush: () => Promise<void>
  /**
   * The tier-1 write hit a DB error (#175 R7). A count of 0 then means "the
   * write failed", not "nothing eligible", so softening must not kick in.
   */
  writeError?: boolean
  /**
   * Last.fm answered nothing for the curated seeds, or tier 1 confirmed nothing while at
   * least half its preview lookups failed. A count of 0 then means "a source is down", not "nothing eligible": softening would
   * rerun the whole pipeline into the same outage.
   */
  sourceDown?: boolean
  /**
   * Tier-1 rows already queued unseen and re-written (not in `count`). A run
   * that only re-queues has a feed: softening must not widen the filters
   * over a quick regenerate.
   */
  requeued?: number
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

  if (uniqueNames.length === 0) {
    console.error(`[engine] FAIL no_unique seeds=${capSeedNames.length} lfm=${lfmTotal} similarFailed=${similarFailed} source=${source}`)
    // The curated cold-start seeds always have similar artists, so none at all means Last.fm is down or refusing us.
    // A run whose own seeds all failed (similarFailed) still softens to cold start first: those lists are usually cached.
    const sourceDown = lfmTotal === 0 && source.endsWith('cold_start')
    const seedsFailed = capSeedNames.length > 0 && similarFailed === capSeedNames.length
    return { count: 0, sourceDown, seedsFailed, partlyFailed: similarFailed > 0, runSecondary: null, flush, metrics: { primaryMs: 0, previewMs: 0, firstBatchMs: 0, misses: 0, similarMs } }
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

  if (baseTop.length === 0) {
    console.error(
      `[engine] FAIL zero_top seeds=${capSeedNames.length} lfm=${lfmTotal} ` +
      `uniq=${uniqueNames.length} ok=${resolved.searchOk} fail=${resolved.searchFail} ` +
      `filtListened=${filtListenedIds.size} cands=${candsCount} source=${source}`
    )
    discard.abort()
    // Names came back (perhaps from the cache) but not one could be looked up: Last.fm is failing.
    // A name list that was all misses is not an outage; a failed mint is the database failing, and fails the build (#349).
    if (resolved.resolved.size === 0 && resolved.mintFail > 0) throw new Error(`artist rows could not be written (${resolved.mintFail} mints failed)`)
    const lookupsDown = resolved.resolved.size === 0 && resolved.lookupFail > 0 && resolved.searchOk === 0
    // Only the cold-start seeds (often in the name cache) can still work: the user's own run goes on to them.
    const sourceDown = lookupsDown && source.endsWith('cold_start')
    return { count: 0, sourceDown, seedsFailed: lookupsDown && !sourceDown, namesFound: resolved.resolved.size > 0, partlyFailed: resolved.lookupFail > 0, runSecondary: null, flush, metrics: { primaryMs: Date.now() - primaryStart, previewMs, firstBatchMs: 0, misses: resolved.cacheMisses, similarMs, exclusionsMs } }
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

  // Two-phase confirm+write (#144):
  //   Tier 1 (blocking): confirm FIRST_BATCH_TARGET, write, return fast.
  //   Tier 2 (deferred): finish primary to TARGET, then secondary pool — all in after().
  // Every artist written in ANY phase is confirmed-playable (comes through confirmToTarget).

  const inTop = new Set(top.map((t) => t.artist.id))
  const tail = pool.filter((s) => !inTop.has(s.artist.id)) // already score-sorted
  const ordered = [...top, ...tail]

  // Opened here: the writer fixes the run's clock, which every row it writes carries.
  const queue = new FeedQueue(supabase, userId).writer(source)
  /** Everything handed to the writer, in every tier; `queue.has` says which of it landed. */
  const attempted: ScoredArtist[] = []

  // ── Tier 1 (blocking): confirm FIRST_BATCH_TARGET artists, write, return fast ──
  const firstBatchStart = Date.now()
  const { kept: firstBatch } = await candidates.confirm(ordered, FIRST_BATCH_TARGET, FIRST_BATCH_ENOUGH)
  const firstBatchMs = Date.now() - firstBatchStart
  previewMs = firstBatchMs // time the user waited for first paint
  // An outage, not one stray error: at least half of this run's iTunes lookups failed.
  const sourceDown = firstBatch.length === 0 && candidates.sourceFailures > 0 && candidates.sourceFailures * 2 >= candidates.sourceLookups
  if (sourceDown) console.error(`[engine] preview_source_down source=${source} failures=${candidates.sourceFailures}/${candidates.sourceLookups}`)

  attempted.push(...firstBatch)
  const tier1Written = await queue.write(firstBatch)

  console.log(
    `[engine] tier1 seeds=${capSeedNames.length} lfm=${lfmTotal} uniq=${uniqueNames.length} ` +
    `ok=${resolved.searchOk} fail=${resolved.searchFail} filtListened=${filtListenedIds.size} ` +
    `cands=${candsCount} firstBatch=${firstBatch.length} written=${tier1Written} source=${source}`
  )

  // ── Background continuation: tier-2 (finish primary to TARGET) + secondary pool ──
  // runSecondary (below) is the run's background half; finish() (called by after() in
  // the route) runs it, then flushes. It:
  //   1. Confirms the rest of `ordered`, up to (TARGET - firstBatch.length) more artists.
  //   2. Writes those (the writer leaves out what this run already wrote).
  //   3. Resolves + confirms + writes the secondary pool (unchanged from before).
  //   4. Only if the Feed is still short: tries the far and adjacent artists that got no place, within the build's slots.
  // Steps 1-3 are `confirmPools`.
  const confirmPools = async (): Promise<number> => {
    let backgroundWritten = 0
    if (signal.aborted) return 0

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
    const { need, tried } = await outsidePicks.late({
      ordered,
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
    count: tier1Written,
    writeError: queue.failed, // tier-1 only: snapshotted before the background tiers run
    requeued: queue.requeued, // tier-1 only, likewise
    sourceDown,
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
 * Runs the cascade for when the primary pipeline returns count=0.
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
}

/**
 * Compose the public result. `finish` = the returned run's secondary pass,
 * then EVERY run's flush (each run has its own collector; a softened retry
 * must not discard the earlier runs' confirmed previews — #162, b3e402c).
 */
function composeResult(final: PipelineRun, runs: PipelineRun[], softenedFilters?: SoftenedFilters): BuildResult {
  return {
    count: final.count,
    requeued: final.requeued ?? 0,
    sourceDown: final.sourceDown ?? false,
    metrics: final.metrics,
    pending: final.runSecondary != null,
    ...(softenedFilters ? { softenedFilters } : {}),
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
  const runs: PipelineRun[] = []
  const run = async (opts: RunPipelineOpts) => {
    const r = await deps.run(opts)
    runs.push(r)
    return r
  }

  // A failed write is not an empty pool (#175 R7): softening would widen the
  // filters for a transient DB error.
  // Likewise a preview-source outage (`sourceDown`).
  const done = (r: PipelineRun) => r.count > 0 || !!r.writeError || !!r.sourceDown || (r.requeued ?? 0) > 0

  const primary = await run(baseOpts)
  if (done(primary)) return composeResult(primary, runs)
  primary.discard?.()

  const softened: SoftenedFilters = { playThreshold: false, coldStart: false }
  const originalPlayThreshold = baseOpts.playThreshold

  let last = primary
  // Soften 1: bump play threshold. Not when the seeds themselves failed: the same lookups would fail again.
  if (!primary.seedsFailed) {
    console.log(`[engine] soften_play_threshold userId=${baseOpts.userId} from=${originalPlayThreshold} to=${originalPlayThreshold + 5}`)
    softened.playThreshold = true
    const r1 = await run({
      ...baseOpts,
      playThreshold: originalPlayThreshold + 5,
      source: 'soften_play_threshold',
    })
    if (done(r1)) return composeResult(r1, runs, softened)
    r1.discard?.()
    last = r1
  }

  // The user's own lookups failed (an outage): a cold-start Feed would replace their queue with strangers.
  // Some failing lookups and nothing written are the same warning, in part: with a queue to keep, say so rather than guess.
  if (deps.keepQueue && (primary.seedsFailed || primary.partlyFailed || last.partlyFailed)) {
    console.error(`[engine] cold_start_withheld userId=${baseOpts.userId} seedsFailed=${!!primary.seedsFailed} partly=${!!(primary.partlyFailed || last.partlyFailed)}`)
    return { ...composeResult(primary, runs), sourceDown: true }
  }

  // Soften 2: cold-start fallback (curated seeds).
  console.log(`[engine] soften_cold_start userId=${baseOpts.userId}`)
  softened.coldStart = true
  const r3 = await run({
    ...baseOpts,
    seedNames: deps.coldStartSeeds(),
    playThreshold: originalPlayThreshold + 5,
    source: 'soften_cold_start',
    userGenres: [],
  })
  const result = composeResult(r3, runs, softened)
  // The user's own lookups failed, so an empty cold start says nothing about their taste: an outage, not "nothing fits" (#352).
  if (primary.seedsFailed && !done(r3) && !r3.namesFound) result.sourceDown = true
  return result
}

/**
 * Runs the recommendation pipeline with auto-soften on empty pool.
 *
 * Returns `softenedFilters` so the UI can show a toast explaining the
 * widening. See `runWithSoftening` for the cascade logic.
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
    }))
  }

  if (start.tagsDown && input.keepQueue) {
    // Last.fm failed every genre tag and nothing else seeds: a generic cold-start Feed would replace the queue they have (#352, #349).
    console.error(`[engine] FAIL tags_down userId=${userId} genres=${start.genres.length}`)
    const none: PipelineRun = { count: 0, sourceDown: true, runSecondary: null, flush: async () => {}, metrics: { primaryMs: 0, previewMs: 0, firstBatchMs: 0, misses: 0, similarMs: 0 } }
    return withGather(composeResult(none, [none]))
  }

  console.log(`[engine] cold_start userId=${userId}`)
  const coldSeeds = curatedArtists(start.passed)
  const run = await runPipeline(makeBaseOpts({ seedNames: coldSeeds, source: 'cold_start', userGenres: [] }))
  return withGather(composeResult(run, [run]))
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
