import type { Artist } from '@/lib/music-provider/types'
import { lastfm, type SimilarArtistRef } from '@/lib/lastfm'
import { createServiceClient } from '@/lib/supabase/server'
import {
  UNDERGROUND_MAX_POPULARITY,
  type BuildResult,
  type RecommendationInput,
  type ScoredArtist,
  type SoftenedFilters,
} from './types'
import { isEligibleForCooldown, loadExclusions, preloadExclusionRows, readSaved, readFeedbackIds, readNameKeys, type PreloadedRows } from './exclusions'
import { PlayableCandidates, livePlayablePorts } from './playable-candidates'
import type { ResolveResult } from './resolve-candidates'
import { ArtistIdentity } from '@/lib/artist-identity'
import { normalizeGenre } from '@/lib/genre/normalize'
import { adjacentGenres } from '@/lib/genre/adjacency'
import coldStartData from '@/data/cold-start-seeds.json'
import { sampleLikes, LIKE_SAMPLE_SIZE } from './window'
import { applyClusterCap } from './cluster-cap'
import { splitResolvePools } from './resolve-pools'
import { shareSeedPlaces } from './seed-places'
import { fetchFarNames, loadListenedGenres, type FarName } from './far-picks'
import { loadPassCut, withCut, withoutCut, type PassCut } from './pass-cut'
import { artistNameKey, leadArtistName } from '@/lib/artist-identity/name-key'
import { currentFavourites, fillGenres, mergeLiked, sampleHistorySeeds, type LikedArtist, type StoredTaste } from '@/lib/history/taste'
import { withinBudget } from '@/lib/within-budget'

/** Soft penalty applied to candidates whose popularity > 50. */
const ADVENTUROUS_MAINSTREAM_PENALTY = 0.08
/** Score = popularity tier × POPULARITY_WEIGHT + seed relevance × RELEVANCE_WEIGHT. */
const POPULARITY_WEIGHT = 0.8
const RELEVANCE_WEIGHT = 0.2
/** Source bonus for adjacent-bleed picks over same-formula main-pool scoring. */
const ADJACENT_BLEED_BONUS = 0.08
/** Selected genres seeded per build (one Last.fm tag lookup each). */
const GENRE_SEEDS_PER_BUILD = 5
/** User needs this many selected_genres before seed cap widens 10 → 15 and medium adjacency opens up. */
const ADAPTIVE_BROADEN_THRESHOLD = 10
const seedCapFor = (userGenres: string[]) => (userGenres.length >= ADAPTIVE_BROADEN_THRESHOLD ? 15 : 10)
/** Slots of a 20-item feed for picks from outside the user's usual. */
const EXPLORE_SLOTS = 10
/** Fewer for someone whose listening history we know: half a feed of strangers read as "not me" (#242). */
const EXPLORE_SLOTS_WITH_HISTORY = 5
const FEED_SIZE = 20
/** Longest tier 1's bleed step waits on the far pool; past it this run's bleed is adjacent-only. */
export const FAR_WAIT_BUDGET_MS = 1500

/**
 * Resolver tuning for the blocking resolves (primary, bleed, far). No
 * per-worker delay: every lookup is a Last.fm getInfo behind the shared
 * Last.fm gate (12 in flight, 20/s, 200 burst — lib/lastfm/limit.ts), which is
 * the one pacing control. The old 125 ms spacing (a Spotify-era 429 guard)
 * added ~1.3 s to a cold build (2026-11-12 bench). A Last.fm throttle surfaces
 * as a getInfo failure (uncached, name dropped), not as `rl`/`retries`.
 * The background secondary resolve keeps the resolver defaults (4 / 200 ms).
 */
const RESOLVE_CONCURRENCY = 6
const RESOLVE_DELAY_MS = 0

/**
 * Return the popularity-tier multiplier for a Spotify popularity value (0–100).
 * `curveK` is the base of the exponential (users.popularity_curve). Smaller =
 * steeper = stronger obscurity preference. Defaults to 0.95 for callers that
 * haven't been plumbed through yet.
 */
export function tierMultiplier(popularity: number, curveK = 0.95): number {
  return Math.pow(curveK, popularity)
}

// ── Seed gathering ──────────────────────────────────────────────────────────

type SupabaseClient = ReturnType<typeof createServiceClient>

/** A failed read must fail the build, not pass for "no picks" and give a generic Feed (#249). */
function rowsOrThrow<T>(table: string, { data, error }: { data: T[] | null; error?: { message: string } | null }): T[] {
  if (error) throw new Error(`${table} read failed: ${error.message}`)
  return data ?? []
}

async function gatherSeedContext(
  userId: string,
  supabase: SupabaseClient,
  /** The build's preloaded thumbs-up read (shared with the exclusions). */
  thumbsUp: ReturnType<typeof readFeedbackIds>,
  thumbsDown: NonNullable<PreloadedRows['thumbsDown']>,
  saved: ReturnType<typeof readSaved>,
): Promise<{ seedNames: string[]; pinnedSeeds: string[]; userGenres: string[]; liked: LikedArtist[] }> {
  const [dbSeeds, likedIds, userRow, disliked] = await Promise.all([
    supabase
      .from('seed_artists')
      .select('name')
      .eq('user_id', userId)
      .then((res) => rowsOrThrow('seed_artists', res).map((r) => r.name as string).filter(Boolean)),

    // Likes and saves are one signal (#245). The full set: sampleLikes()
    // below draws a stable 10 of them within a cache window.
    // See docs/archive/prd-diversity-overhaul.md (M1).
    Promise.all([thumbsUp, saved, thumbsDown]).then(([up, saves, down]) => {
      const passed = new Set(rowsOrThrow('feedback', down).map((r) => r.artist_id))
      const ids = [...rowsOrThrow('feedback', up), ...rowsOrThrow('saves', saves)].map((r) => r.artist_id)
      return [...new Set(ids)].filter((id) => id && !passed.has(id))
    }),

    supabase
      .from('users')
      .select('selected_genres, lastfm_taste, statsfm_taste')
      .eq('id', userId)
      .maybeSingle()
      .then(({ data, error }) => {
        if (error) throw new Error(`users read failed: ${error.message}`)
        return data
      }),

    // A thumbs-down outranks a play count, a save and a genre's top list. By
    // name: the roster can hold several rows for one artist (#168).
    thumbsDown
      .then((res) => readNameKeys(supabase, rowsOrThrow('feedback', res).map((r) => r.artist_id)))
      .then((keys) => new Set(keys.values())),
  ])
  const allowed = (name: string) => !disliked.has(artistNameKey(name))

  const sampledLikes = sampleLikes(likedIds, userId)
  const liked = mergeLiked(userRow?.lastfm_taste as StoredTaste | null, userRow?.statsfm_taste as StoredTaste | null)
    .filter((a) => allowed(a.name))
  const chosenGenres = (userRow?.selected_genres as string[] | null) ?? []
  const userGenres = fillGenres(chosenGenres, liked, GENRE_SEEDS_PER_BUILD)
  // Five genres per build, sampled so every selected genre gets a turn (#216):
  // the first five alone meant a twelve-genre user was only ever seeded from five.
  const topGenres = shuffle([...userGenres]).slice(0, GENRE_SEEDS_PER_BUILD)

  const [likeNames, genreBatches] = await Promise.all([
    // Resolve sampled like/save IDs → names via the roster (the nightly cron
    // deletes old recommendation_cache rows, so a like would stop seeding).
    sampledLikes.length === 0
      ? Promise.resolve([] as string[])
      : supabase
          .from('artists')
          .select('name')
          .in('id', sampledLikes)
          .then((res) => rowsOrThrow('artists', res).map((row) => row.name as string).filter(Boolean)),
    // Genre seed names from Last.fm tags (each cached).
    topGenres.length === 0
      ? Promise.resolve([] as string[][])
      : // Default limit (20). Pre-#175 F15 a bare `.map(fn)` passed the array
      // INDEX as the limit, so genre seeds asked Last.fm for 0..4 artists.
      Promise.all(topGenres.map((tag) => lastfm.tagTopArtists(tag))),
  ])

  console.log(
    `[engine] gather userId=${userId} selected_genres=${JSON.stringify(topGenres)} ` +
    `dbSeeds=${dbSeeds.length} likesAndSaves=${likedIds.length} ` +
    `likeSample=${sampledLikes.length}/${LIKE_SAMPLE_SIZE} historyLiked=${liked.length} ` +
    `genreNames=${genreBatches.flat().length}`
  )

  const cap = seedCapFor(userGenres)
  // Old favourites only fill places nothing else wants.
  const history = sampleHistorySeeds(currentFavourites(liked), Math.floor(cap / 2))
  // Genres filled in from history don't hold the chosen genres' place.
  const genreNames = (chosen: boolean) =>
    shuffle([...new Set(genreBatches.filter((_, i) => chosenGenres.includes(topGenres[i]) === chosen).flat())].filter(allowed))
  const likes = shuffle(likeNames.filter(allowed))
  // One save must not narrow a whole Feed to its neighbours: without picks or history, curated artists join it.
  const curated = likes.length > 0 && dbSeeds.length === 0 && liked.length === 0 ? sampleColdStartSeeds().filter(allowed) : []
  const seedNames = shareSeedPlaces(cap, {
    history,
    picks: shuffle([...dbSeeds]),
    likes,
    genres: genreNames(true),
    // Their own artists, old favourites too, before a genre's most famous ones.
    filler: [...sampleHistorySeeds(liked.filter((a) => !history.includes(a.name)), cap), ...genreNames(false), ...curated],
  })
  return { seedNames, pinnedSeeds: dbSeeds, userGenres, liked }
}

function shuffle<T>(arr: T[]): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[arr[i], arr[j]] = [arr[j], arr[i]]
  }
  return arr
}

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

/**
 * Post-pipeline merge that injects the exploration budget (`slots`, default 10) at
 * positions where it can't displace the top relevance picks. The slots fill
 * from the far pool first (`far`, #205) and adjacent-genre bleed covers any
 * shortfall (close, optionally medium, adjacent tags of `userGenres`,
 * excluding tags the user already selected).
 *
 * Position constraint lives ONLY here — `greedyPickTop` is pure relevance,
 * bleed is pure discovery, and the merge is where the policy lands.
 */
export interface AugmentAdjacentOpts {
  userGenres: string[]
  popularityCurve: number
  undergroundMode?: boolean
  slots?: number
  /**
   * The far pool: already-gated artists keyed by input name (null = nothing),
   * and each name's genre label for `why.outsideUsual`.
   */
  far?: { resolved: Promise<Map<string, Artist> | null>; labelOf: (name: string) => string | undefined }
  /**
   * The adjacent pool, read only when the far pool leaves slots open (so a full
   * far pool never waits on it). The engine hands in a `fetchAdjacentPool`
   * already in flight, wrapped in its wait budget; omitted = no adjacent bleed.
   */
  adjacentPool?: () => Promise<AdjacentPool | null>
  /** Score cut for artists similar to ones the user passed on (#247); omitted = none. */
  passCut?: PassCut
}

/** Same formula for far and adjacent picks: main-pool scoring at a fixed relevance, plus the bleed bonus. */
function bleedScore(artist: Artist, opts: AugmentAdjacentOpts): number {
  const tier = tierMultiplier(artist.popularity, opts.popularityCurve)
  const discoveryPenalty = opts.undergroundMode ? Math.pow((100 - artist.popularity) / 100, 2) : 1
  const baseScore = tier * POPULARITY_WEIGHT + 0.3 * RELEVANCE_WEIGHT
  const mainstreamPenalty = artist.popularity > 50 ? ADVENTUROUS_MAINSTREAM_PENALTY : 0
  return withCut(baseScore * discoveryPenalty + ADJACENT_BLEED_BONUS - mainstreamPenalty, opts.passCut?.(artist.name))
}

/** The bleed's candidates: resolved artists keyed by input name, plus each name's first tag. */
export interface AdjacentPool {
  resolved: Map<string, Artist>
  nameToTag: Map<string, string>
}

/**
 * Bleed phase 1: sample adjacent tags, fetch their artists, resolve them. It
 * does not depend on the base pick, so the engine starts it alongside the
 * primary resolve and hands it in as `opts.adjacentPool`; scoring drops any
 * name the base already holds. `skipNamesLc` only trims resolve work.
 * null = no adjacent tags to sample.
 */
export async function fetchAdjacentPool(
  opts: {
    userGenres: string[]
    adaptiveBroadening?: boolean
    fetchTagArtists: (tag: string) => Promise<string[]>
    /** Resolve names → artists, keyed by input name, with the user's exclusions already applied. */
    resolveArtists: (names: string[]) => Promise<Map<string, Artist>>
  },
  skipNamesLc: Set<string> = new Set()
): Promise<AdjacentPool | null> {
  if (opts.userGenres.length === 0) return null
  const userGenreKeys = new Set(opts.userGenres.map((g) => normalizeGenre(g)))
  const tagSet = new Set<string>()
  // Every selected genre contributes (#216); the shuffle + cap below bound the Last.fm calls.
  for (const g of opts.userGenres) {
    for (const adj of adjacentGenres(g, 'close')) {
      if (!userGenreKeys.has(normalizeGenre(adj))) tagSet.add(adj)
    }
    if (opts.adaptiveBroadening) {
      for (const adj of adjacentGenres(g, 'medium')) {
        if (!userGenreKeys.has(normalizeGenre(adj))) tagSet.add(adj)
      }
    }
  }

  const tags = shuffle([...tagSet])
  // Each tag yields ~20 Last.fm names, from which most filter out: 10 tags
  // leave the 10-slot budget enough survivors after dedup + exclusions.
  const sampled = tags.slice(0, 10)
  if (sampled.length === 0) return null

  const fetchResults = await Promise.all(
    sampled.map(async (tag) => ({ tag, names: await opts.fetchTagArtists(tag) }))
  )
  const nameToTag = new Map<string, string>()
  for (const { tag, names } of fetchResults) {
    for (const n of names) {
      const key = n.toLowerCase()
      if (!nameToTag.has(key)) nameToTag.set(key, tag)
    }
  }

  const toResolve = [...new Set(fetchResults.flatMap((r) => r.names))].filter((n) => !skipNamesLc.has(n.toLowerCase()))
  const resolved = toResolve.length === 0 ? new Map<string, Artist>() : await opts.resolveArtists(toResolve)
  return { resolved, nameToTag }
}

/** Bleed phase 2: score the pool's artists, skipping any name the base already holds. */
async function adjacentCandidates(base: ScoredArtist[], opts: AugmentAdjacentOpts): Promise<ScoredArtist[]> {
  const baseNameLc = new Set(base.map((b) => b.artist.name.toLowerCase()))
  const pool = await opts.adjacentPool?.()
  if (!pool) return []
  const scored: ScoredArtist[] = []
  for (const [name, artist] of pool.resolved.entries()) {
    if (baseNameLc.has(name.toLowerCase())) continue
    const tag = pool.nameToTag.get(name.toLowerCase()) ?? ''
    scored.push({
      artist: { ...artist, topTracks: artist.topTracks ?? [] },
      score: bleedScore(artist, opts),
      why: { sourceArtists: tag ? [tag] : [], genres: artist.genres.slice(0, 2), friendBoost: [] },
      source: 'adjacent_bleed',
    })
  }
  return scored
}

async function farCandidates(far: NonNullable<AugmentAdjacentOpts['far']>, opts: AugmentAdjacentOpts): Promise<ScoredArtist[]> {
  const resolved = await far.resolved
  const scored: ScoredArtist[] = []
  for (const [name, artist] of resolved ?? []) {
    const label = far.labelOf(name)
    if (!label) continue
    scored.push({
      artist: { ...artist, topTracks: artist.topTracks ?? [] },
      score: bleedScore(artist, opts),
      // sourceArtists = the label so the feed interleave spreads far picks out.
      why: { sourceArtists: [label], genres: artist.genres.slice(0, 2), friendBoost: [], outsideUsual: label },
      source: 'far_pool',
    })
  }
  return scored
}

export async function augmentWithAdjacent(
  base: ScoredArtist[],
  opts: AugmentAdjacentOpts
): Promise<ScoredArtist[]> {
  const far = opts.far
  if (base.length === 0 || (opts.userGenres.length === 0 && !far)) return base

  // Exploration budget (M3), out of a 20-item feed.
  const N = opts.slots ?? EXPLORE_SLOTS
  const startPos = 3
  if (base.length <= startPos) return base

  // Far first; adjacent only tops up a far shortfall, so a full far pool never
  // waits on it. (The engine starts both pools before this step, so reading
  // them in turn costs no serial latency.)
  const used = new Set(base.map((b) => b.artist.id))
  const picks: ScoredArtist[] = []
  const take = (list: ScoredArtist[]) => {
    for (const c of list.sort((a, b) => b.score - a.score)) {
      if (picks.length >= N) break
      if (used.has(c.artist.id)) continue
      if (opts.undergroundMode && (c.artist.popularity ?? 0) > UNDERGROUND_MAX_POPULARITY) continue
      used.add(c.artist.id)
      picks.push(c)
    }
  }
  if (far) take(await farCandidates(far, opts))
  if (picks.length < N && opts.userGenres.length > 0) take(await adjacentCandidates(base, opts))
  if (picks.length === 0) return base

  const mergeable = base.slice(startPos).map((item, idx) => ({
    score: item.score,
    idx: idx + startPos,
  }))
  mergeable.sort((a, b) => a.score - b.score)
  const toReplace = new Set(mergeable.slice(0, picks.length).map((m) => m.idx))

  // The feed lists rows by score, so each pick takes at most the score of the
  // base item it replaces, kept strictly below the row before it (never above
  // the protected top picks): its merge position survives the feed's score sort.
  const protectedMin = Math.min(...base.slice(0, startPos).map((b) => b.score))
  const out: ScoredArtist[] = []
  let pickIdx = 0
  for (let i = 0; i < base.length; i++) {
    if (toReplace.has(i) && pickIdx < picks.length) {
      const prev = out.length > 0 ? out[out.length - 1].score : Infinity
      // A pick must not inherit the cut of the passed look-alike it replaces (#247).
      const replaced = withoutCut(base[i].score, opts.passCut?.(base[i].artist.name))
      const cap = Math.min(replaced, protectedMin, prev - 1e-9)
      const pick = picks[pickIdx++]
      out.push(pick.score < cap ? pick : { ...pick, score: cap })
    } else {
      out.push(base[i])
    }
  }
  return out
}

export interface RunPipelineOpts {
  seedNames: string[]
  /** The user's onboarding seed artists: never recommended back, even past the seed cap. */
  pinnedSeeds?: string[]
  /** Artists the user plays a lot: never recommended back, named as "you play" on cards, and they shrink the exploration budget. */
  playedNames?: string[]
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
  /**
   * Exclusion rows read once per build and shared by every soften run (the
   * reruns differ only in play threshold, applied when deriving).
   */
  preloadedRows?: PreloadedRows
  /** "Less like this" (#247): starts on the first call, shared by soften runs. Never rejects. */
  passCut?: () => Promise<PassCut>
}

/**
 * One pipeline run, before composition into the public BuildResult: the
 * tier-1 result plus its two halves of background work, kept apart because
 * softening flushes EVERY run's confirms but finishes only the returned run.
 */
export interface PipelineRun {
  count: number
  metrics: BuildResult['metrics']
  /** Tier-2 + secondary confirm/write; null when the run failed early. */
  runSecondary: (() => Promise<number>) | null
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
    seedNames, pinnedSeeds = [], playedNames = [], userId, playThreshold, popularityCurve, supabase,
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

  // The one exclusion policy (#175 D3): thumbs-down, listened over the play
  // threshold (by id, or by name for id-less history rows), and the 7-day
  // seen / dismissed cooldown — applied BEFORE confirm so no iTunes call is
  // spent on an artist writeScored would discard. Depends only on the user,
  // so it loads alongside the Last.fm hops; awaited where first needed.
  const exclusionsStart = Date.now()
  let exclusionsMs = 0
  const exclusionsPromise = loadExclusions(
    supabase, userId, { playThreshold, nameFallback: true, liked: true }, undefined, o.preloadedRows,
  ).then((e) => {
    exclusionsMs = Date.now() - exclusionsStart
    return e
  })
  void exclusionsPromise.catch(() => {}) // an early-failing run never awaits it

  const similarStart = Date.now()
  const similarOf = async (seeds: string[]) => {
    await lastfm.prefetch('similar', seeds) // one cache SELECT for every seed
    const firstHop = await Promise.all(
      seeds.map(async (name) => ({
        seed: name,
        items: await lastfm.similarArtists(name),
      }))
    )
    return runDeepHop(firstHop, (n) => lastfm.similarArtists(n), 3, (names) => lastfm.prefetch('similar', names))
  }
  const lfmRefResults = await similarOf(capSeedNames)
  const similarMs = Date.now() - similarStart
  // After the hops, so its lookups don't take their places in the Last.fm gate.
  const passCutPromise = o.passCut?.()

  const namesOf = (results: typeof lfmRefResults) => results.map(({ seed, items }) => ({
    seed,
    names: items.map((i) => i.name),
  }))
  const lfmResults = namesOf(lfmRefResults)

  const knownNames = new Set([...capSeedNames, ...pinnedSeeds, ...playedNames].map((n) => n.toLowerCase()))
  const played = new Set(playedNames.map((n) => n.toLowerCase()))
  /** Same artist, other spelling: "Tyler the Creator" for "Tyler, The Creator". */
  const playedKeys = new Set(playedNames.map(artistNameKey))
  /** Artists the user picked themselves (onboarding / Settings); genre and cold-start seeds are not in here. */
  const pinnedKeys = new Set(pinnedSeeds.map(artistNameKey))
  /** The name, or the lead of a joint credit, is one of `keys` (#290). */
  const hasName = (keys: Set<string>, name: string) => {
    const lead = leadArtistName(name)
    return keys.has(artistNameKey(name)) || (lead !== null && keys.has(artistNameKey(lead)))
  }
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
    console.error(`[engine] FAIL no_unique seeds=${capSeedNames.length} lfm=${lfmTotal} source=${source}`)
    // The curated cold-start seeds always have similar artists, so none at all means Last.fm is down or refusing us.
    const sourceDown = lfmTotal === 0 && source.endsWith('cold_start')
    return { count: 0, sourceDown, runSecondary: null, flush, metrics: { primaryMs: 0, previewMs: 0, firstBatchMs: 0, misses: 0, retries: 0, rateLimited: false, similarMs } }
  }

  const exclusions = await exclusionsPromise
  // Distinct ids hidden as listened (baseline counted per id, not per name).
  const filtListenedIds = new Set<string>()
  /** Every feed candidate gate: exclusions + underground cap. */
  const feedKeeps = (artist: Artist, countListened = false): boolean => {
    if (hasName(playedKeys, artist.name) || hasName(pinnedKeys, artist.name)) return false
    const why = exclusions.reason(artist)
    if (why) {
      if (countListened && why === 'listened') filtListenedIds.add(artist.id)
      return false
    }
    if (undergroundMode && (artist.popularity ?? 0) > UNDERGROUND_MAX_POPULARITY) return false
    return true
  }
  /** A picked or capped seed is never recommended back — the bleed and far pools skip round-robin's check. */
  const notSeed = (artist: Artist) => {
    const lead = leadArtistName(artist.name)
    return !knownNames.has(artist.name.toLowerCase()) && !(lead && knownNames.has(lead.toLowerCase())) && !hasName(playedKeys, artist.name)
  }

  // Far pool (#205): resolved + gated in parallel with the primary resolve, so
  // only a far fetch slower than the whole primary path can block tier 1.
  const farLabels = new Map<string, string>()
  let farMs: number | undefined
  let farWaitMs: number | undefined
  let farTimedOut = false
  const farResolved: Promise<Map<string, Artist> | null> | null = o.farNames
    ? o.farNames.then(async ({ names, ms }) => {
        farMs = ms
        for (const f of names) farLabels.set(f.name.toLowerCase(), f.label)
        if (names.length === 0) return null
        return (await candidates.resolve(names.map((f) => f.name), {
          keep: (a) => feedKeeps(a) && notSeed(a),
          concurrency: RESOLVE_CONCURRENCY,
          delayMs: RESOLVE_DELAY_MS,
          signal,
        })).artists
      }).catch((err) => {
        console.error(`[engine] far_resolve_fail source=${source} err=${err instanceof Error ? err.message : err}`)
        return null
      })
    : null
  // Adjacent-genre bleed, phase 1 (tag fetch + resolve), runs alongside the
  // primary resolve: it needs only the user's genres and the exclusions.
  // Same pipeline + tuning as the primary: gated by
  // the exclusions AND rehydrated, so a bleed pick with a cached preview (or a
  // fresh negative) never re-hits iTunes.
  const bleedStart = Date.now()
  let bleedMs: number | undefined
  let bleedTimedOut = false
  const bleedPool = userGenres.length > 0
    ? fetchAdjacentPool({
        userGenres,
        adaptiveBroadening: widenSeedCap,
        fetchTagArtists: (tag) => lastfm.tagTopArtists(tag),
        resolveArtists: async (names) =>
          (await candidates.resolve(names, {
            keep: (a) => !exclusions.reason(a) && notSeed(a),
            concurrency: RESOLVE_CONCURRENCY,
            delayMs: RESOLVE_DELAY_MS,
            signal,
          })).artists,
      // The primary resolve already covers these names; scoring drops any the
      // base holds anyway. (Not the secondary/round-robin tail: those may never
      // reach the feed, and skipping them would thin the bleed.)
      }, new Set(uniqueNames.map((n) => n.toLowerCase()))).finally(() => { bleedMs = Date.now() - bleedStart })
    : null
  void bleedPool?.catch(() => {}) // a zero-top run returns before awaiting it

  let previewMs = 0
  const primaryStart = Date.now()
  // Resolve → gate → rehydrate: warm artists arrive at preview-confirmation
  // already confirmed (no iTunes call); cold ones fall through to iTunes/Spotify.
  const resolvePrimary = (names: string[]) => candidates.resolve(names, {
    keep: (a) => feedKeeps(a, true),
    concurrency: RESOLVE_CONCURRENCY,
    delayMs: RESOLVE_DELAY_MS,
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

  // Local scorer — shared by the primary pool, the backfill reserve and the
  // secondary pass so all three are ranked on the same scale.
  const scoreCandidate = (artist: Artist, seedArtists: string[], src: string): ScoredArtist => {
    const seedRelevance = Math.min(Math.sqrt(seedArtists.length) / Math.sqrt(6), 1)
    const tier = tierMultiplier(artist.popularity, popularityCurve)
    const discoveryPenalty = undergroundMode
      ? Math.pow((100 - artist.popularity) / 100, 2)
      : 1
    const baseScore = tier * POPULARITY_WEIGHT + seedRelevance * RELEVANCE_WEIGHT
    const mainstreamPenalty = artist.popularity > 50 ? ADVENTUROUS_MAINSTREAM_PENALTY : 0
    const score = withCut(baseScore * discoveryPenalty - mainstreamPenalty, passCut?.(artist.name))
    const sourceArtists = seedArtists.slice(0, 2)
    return {
      artist: { ...artist, topTracks: artist.topTracks ?? [] },
      score,
      why: {
        sourceArtists,
        genres: artist.genres.slice(0, 2),
        friendBoost: [],
        ...(sourceArtists.length > 0 && sourceArtists.every((n) => played.has(n.toLowerCase())) ? { played: true as const } : {}),
      },
      source: src,
    }
  }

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
    const sourceDown = resolved.resolved.size === 0 && resolved.searchFail > 0 && resolved.searchOk === 0
    return { count: 0, sourceDown, runSecondary: null, flush, metrics: { primaryMs: Date.now() - primaryStart, previewMs, firstBatchMs: 0, misses: resolved.cacheMisses, retries: resolved.searchRetries, rateLimited: resolved.rateLimited, similarMs, exclusionsMs } }
  }

  // The secondary resolve starts once the run has a pick (a zero-top run never
  // pays for it), so it doesn't compete with the primary resolve for the
  // Last.fm gate. A full pick only needs it in `runSecondary` (from `after()`),
  // so it runs at the polite defaults. A short pick needs it sooner (the
  // feed is thin, and one under the first batch even awaits it below), so it
  // gets the blocking tuning and overlaps the bleed wait. Gated + rehydrated by the same pipeline, so the
  // backfill reserve and the secondary tier both arrive filtered and warm.
  const short = baseTop.length < TARGET
  const secondaryResolvePromise = secondaryNames.length === 0
    ? null
    : candidates.resolve(secondaryNames, {
        keep: (a) => feedKeeps(a),
        ...(short ? { concurrency: RESOLVE_CONCURRENCY, delayMs: RESOLVE_DELAY_MS } : {}),
      }).catch((err): Awaited<ReturnType<typeof candidates.resolve>> => {
        // A failed secondary resolve must neither go unhandled (a zero-top run never awaits it) nor
        // take the cards already confirmed down with it (#284).
        console.error(`[engine] secondary_resolve_fail source=${source} err=${err instanceof Error ? err.message : err}`)
        return { artists: new Map(), stats: { resolved: new Map() } as ResolveResult }
      })

  // Adjacent-genre bleed, phase 2: merge into the pick (positions past the
  // top relevance picks only).
  let top = baseTop
  if (userGenres.length > 0 || farResolved) {
    const augmentStart = Date.now()
    top = await augmentWithAdjacent(baseTop, {
      userGenres,
      popularityCurve,
      undergroundMode,
      passCut,
      slots: playedNames.length > 0 ? EXPLORE_SLOTS_WITH_HISTORY : EXPLORE_SLOTS,
      // Started alongside the primary resolve (above); null when there are no
      // user genres. Read only when the far pool leaves slots open; together the
      // two waits stay within FAR_WAIT_BUDGET_MS of the bleed-step start.
      adjacentPool: bleedPool
        ? () => withinBudget(bleedPool, Math.max(0, augmentStart + FAR_WAIT_BUDGET_MS - Date.now())).then((r) => {
            if (r !== undefined) return r
            bleedTimedOut = true
            return null
          })
        : undefined,
      far: farResolved
        ? {
            // Bleed-step start → far pool ready (≈0 when it finished during the primary resolve).
            // A far pool slower than FAR_WAIT_BUDGET_MS is dropped for this run (adjacent bleed only).
            resolved: withinBudget(farResolved, FAR_WAIT_BUDGET_MS).then((r) => {
              farWaitMs = Date.now() - augmentStart
              if (r !== undefined) return r
              farTimedOut = true
              // The fetch may still be running: report its wall-clock so far.
              if (farMs === undefined && o.farStartedAt !== undefined) farMs = Date.now() - o.farStartedAt
              return null
            }),
            labelOf: (name) => farLabels.get(name.toLowerCase()),
          }
        : undefined,
    })
  }

  // 25% cluster cap (M2) — greedyPickTop's soft penalty nudges diversity, but
  // a high-signal user with one dominant genre can still exceed the budget.
  // Applied AFTER the bleed merge (its picks often share an adjacent tag), by
  // swapping over-budget picks with the best remaining pool tail whose primary
  // genre is under-cap.
  const topIds = new Set(top.map((s) => s.artist.id))
  const capStats = applyClusterCap(
    top,
    pool.filter((s) => !topIds.has(s.artist.id)),
    (s: ScoredArtist) => s.artist.genres[0] ?? 'unknown',
  )
  console.log(
    `[engine] cluster-cap source=${source} swaps=${capStats.swaps} ` +
    `topGenre=${capStats.topGenre} topShare=${capStats.topShare.toFixed(2)}`
  )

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

  const now = new Date()
  const expiresAt = new Date(now)
  expiresAt.setDate(expiresAt.getDate() + 30)

  // writtenIds tracks all ids written across tier-1, tier-2, and secondary to
  // avoid duplicate confirms or upserts.
  const writtenIds = new Set<string>()
  let writeError = false
  /** Rows re-written that were already queued unseen (not counted as new). */
  let requeued = 0

  /**
   * Write a set of confirmed ScoredArtists to recommendation_cache, skipping
   * cooldown-ineligible rows and ids already written this run. Returns the
   * number of rows NEW to the feed: inserts plus resurfaced rows. A row that
   * was already queued unseen is still re-written (F-C) but not counted, so a
   * build that only re-queues what the user already has reads as empty and
   * softens instead of reporting success with zero new cards.
   *
   * Cooldown state is read fresh from the DB for the given items. Writes:
   *   - new rows (none in the cache): an upsert carrying NO seen_at / skip_at
   *     (column defaults), and `created_at: now`.
   *   - existing rows (unseen, or resurfaced: seen > 7 days ago, no skip_at —
   *     owner decision D1, #175 F26): a conditional UPDATE (R4) with
   *     `seen_at: null` so the feed shows them, and `created_at: now` so the
   *     nightly cron's 3-day unseen expiry doesn't expire them again (F-C).
   */
  async function writeScored(items: ScoredArtist[]): Promise<number> {
    // Exclude ids already written in a previous phase. One row per artist id (best
    // score): Postgres rejects a whole upsert that names one conflict key twice (21000).
    const byId = new Map<string, ScoredArtist>()
    for (const item of items) {
      if (writtenIds.has(item.artist.id)) continue
      const dup = byId.get(item.artist.id)
      if (!dup || item.score > dup.score) byId.set(item.artist.id, item)
    }
    const fresh = [...byId.values()]
    if (fresh.length === 0) return 0

    const ids = fresh.map((item) => item.artist.id)
    const { data: existingCache, error: readErr } = await supabase
      .from('recommendation_cache')
      .select('artist_id, seen_at, skip_at')
      .eq('user_id', userId)
      .in('artist_id', ids)

    // Fail safe (#175 F17): without the cooldown read every item looks "not in
    // cache" and could be resurfaced or written over a live dismissal. Write
    // nothing instead.
    if (readErr) {
      console.error(`[engine] cooldown_read_error source=${source} err=${readErr.message}`)
      writeError = true
      return 0
    }

    const existing = new Map<string, { seen_at: string | null; skip_at: string | null }>()
    for (const row of existingCache ?? []) existing.set(row.artist_id, row)

    const inserts = []
    const rewrites: Array<{ row: Record<string, unknown> & { artist_id: string }; seenAt: string | null }> = []
    for (const item of fresh) {
      const prev = existing.get(item.artist.id)
      if (prev && !isEligibleForCooldown(prev.seen_at, prev.skip_at, now)) continue
      const row = {
        user_id: userId,
        artist_id: item.artist.id,
        artist_data: item.artist,
        score: item.score,
        why: item.why,
        source: item.source,
        expires_at: expiresAt.toISOString(),
      }
      // A re-written row gets a fresh created_at too (#175 F-C): the nightly
      // cron expires unseen rows by created_at age, so keeping the old one
      // would expire a just-refreshed unseen row again that night.
      if (prev) rewrites.push({ row: { ...row, seen_at: null, created_at: now.toISOString() }, seenAt: prev.seen_at })
      // Brand-new: seen_at / skip_at from the DB defaults. created_at is stamped here, on the
      // same clock as the rewrites, because replace mode deletes the rows older than its build.
      else inserts.push({ ...row, created_at: now.toISOString() })
    }

    let written = 0
    if (inserts.length > 0) {
      const { error } = await supabase
        .from('recommendation_cache')
        .upsert(inserts, { onConflict: 'user_id,artist_id' })
      if (error) {
        console.error(`[engine] upsert_error source=${source} err=${error.message}`)
        writeError = true
      } else {
        for (const row of inserts) writtenIds.add(row.artist_id)
        written += inserts.length
      }
    }

    // Existing rows are re-written by a conditional UPDATE per row, never an
    // upsert (#175 R4): it lands only while the row is still exactly what we
    // read (same seen_at, no skip_at), so a dismiss / thumbs-down / save
    // landing between the read above and this write is never undone.
    const results = await Promise.all(
      rewrites.map(({ row, seenAt }) => {
        const q = supabase
          .from('recommendation_cache')
          .update(row)
          .eq('user_id', userId)
          .eq('artist_id', row.artist_id)
          .is('skip_at', null)
        return (seenAt ? q.eq('seen_at', seenAt) : q.is('seen_at', null)).select('artist_id')
      }),
    )
    let resurfacedN = 0
    let requeuedN = 0
    for (const [i, { data, error }] of results.entries()) {
      if (error) {
        console.error(`[engine] rewrite_error source=${source} err=${error.message}`)
        writeError = true
      }
      for (const r of data ?? []) {
        writtenIds.add(r.artist_id)
        if (rewrites[i].seenAt) resurfacedN++
        else requeuedN++
      }
    }
    written += resurfacedN
    requeued += requeuedN
    if (resurfacedN > 0 || requeuedN > 0) {
      console.log(`[engine] rewritten source=${source} resurfaced=${resurfacedN} requeued=${requeuedN}`)
    }
    return written
  }

  // ── Tier 1 (blocking): confirm FIRST_BATCH_TARGET artists, write, return fast ──
  const firstBatchStart = Date.now()
  const { kept: firstBatch } = await candidates.confirm(ordered, FIRST_BATCH_TARGET, FIRST_BATCH_ENOUGH)
  const firstBatchMs = Date.now() - firstBatchStart
  previewMs = firstBatchMs // time the user waited for first paint
  // An outage, not one stray error: at least half of this run's iTunes lookups failed.
  const sourceDown = firstBatch.length === 0 && candidates.sourceFailures > 0 && candidates.sourceFailures * 2 >= candidates.sourceLookups
  if (sourceDown) console.error(`[engine] preview_source_down source=${source} failures=${candidates.sourceFailures}/${candidates.sourceLookups}`)

  const tier1Written = await writeScored(firstBatch)

  console.log(
    `[engine] tier1 seeds=${capSeedNames.length} lfm=${lfmTotal} uniq=${uniqueNames.length} ` +
    `ok=${resolved.searchOk} fail=${resolved.searchFail} filtListened=${filtListenedIds.size} ` +
    `cands=${candsCount} firstBatch=${firstBatch.length} written=${tier1Written} source=${source}`
  )

  // ── Background continuation: tier-2 (finish primary to TARGET) + secondary pool ──
  // runSecondary is the run's background half; finish() (called by after() in
  // the route) runs it, then flushes. It:
  //   1. Confirms the rest of `ordered`, up to (TARGET - firstBatch.length) more artists.
  //   2. Writes those via writeScored (deduped against writtenIds).
  //   3. Resolves + confirms + writes the secondary pool (unchanged from before).
  const runSecondary = async (): Promise<number> => {
    let backgroundWritten = 0

    // ── Tier 2: finish primary to TARGET ──
    const tier2Need = TARGET - firstBatch.length
    const shown = new Set(firstBatch.map((s) => s.artist.id))
    const rest = ordered.filter((s) => !shown.has(s.artist.id))
    if (tier2Need > 0 && rest.length > 0) {
      const { kept: tier2Batch } = await candidates.confirm(rest, tier2Need)
      if (tier2Batch.length > 0) {
        const written = await writeScored(tier2Batch)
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

    const secondaryCandidates: Array<{ artist: Artist; seedArtists: string[] }> = []
    for (const [name, artist] of secondaryResolved.artists) {
      if (writtenIds.has(artist.id)) continue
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
    const { kept: secConfirmed } = await candidates.confirm(secondaryScored, TARGET)

    if (secConfirmed.length > 0) {
      const secWritten = await writeScored(secConfirmed)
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

  return {
    count: tier1Written,
    writeError, // tier-1 only: snapshotted before the background tiers run
    requeued, // tier-1 only, likewise
    sourceDown,
    runSecondary,
    flush,
    metrics: {
      primaryMs,
      previewMs,
      firstBatchMs,
      misses: resolved.cacheMisses,
      retries: resolved.searchRetries,
      rateLimited: resolved.rateLimited,
      ...(farMs !== undefined ? { farMs } : {}),
      ...(farWaitMs !== undefined ? { farWaitMs } : {}),
      ...(farTimedOut ? { farTimedOut } : {}),
      ...(bleedTimedOut ? { bleedTimedOut } : {}),
      similarMs,
      exclusionsMs,
      bleedMs,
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
    finish: async () => {
      try {
        await final.runSecondary?.()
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

  const softened: SoftenedFilters = { playThreshold: false, coldStart: false }
  const originalPlayThreshold = baseOpts.playThreshold

  // Soften 1: bump play threshold.
  console.log(`[engine] soften_play_threshold userId=${baseOpts.userId} from=${originalPlayThreshold} to=${originalPlayThreshold + 5}`)
  softened.playThreshold = true
  const r1 = await run({
    ...baseOpts,
    playThreshold: originalPlayThreshold + 5,
    source: 'soften_play_threshold',
  })
  if (done(r1)) return composeResult(r1, runs, softened)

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
  return composeResult(r3, runs, softened)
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

  // The exclusion rows every run needs, read once and alongside the gather.
  const preloadedRows = preloadExclusionRows(supabase, userId)
  for (const rows of Object.values(preloadedRows)) void Promise.resolve(rows).catch(() => {}) // awaited by the runs
  const gatherStart = Date.now()
  const { seedNames, pinnedSeeds, userGenres, liked } = await gatherSeedContext(userId, supabase, preloadedRows.thumbsUp, preloadedRows.thumbsDown, preloadedRows.saved)
  const gatherMs = Date.now() - gatherStart
  const withGather = (r: BuildResult): BuildResult => ({ ...r, metrics: { ...r.metrics, gatherMs } })
  const identity = new ArtistIdentity(supabase)
  const farStartedAt = Date.now()
  const farNames = startFarFetch(supabase, userId, userGenres)
  let passCutOnce: Promise<PassCut> | undefined
  const passCut = () => (passCutOnce ??= loadPassCut(supabase, userId, preloadedRows))

  const makeBaseOpts = (overrides: Partial<RunPipelineOpts>): RunPipelineOpts => ({
    seedNames,
    pinnedSeeds,
    playedNames: liked.map((a) => a.name),
    topUpSeeds: liked.length > 0 ? sampleColdStartSeeds : undefined,
    userId,
    playThreshold,
    popularityCurve,
    supabase,
    source: 'multi_source',
    undergroundMode,
    userGenres,
    identity,
    farNames,
    farStartedAt,
    preloadedRows,
    passCut,
    ...overrides,
  })

  if (seedNames.length > 0) {
    console.log(
      `[engine] start userId=${userId} seeds=${seedNames.length} userGenres=${userGenres.length}`
    )
    return withGather(await runWithSoftening(makeBaseOpts({}), {
      run: runPipeline,
      coldStartSeeds: sampleColdStartSeeds,
    }))
  }

  console.log(`[engine] cold_start userId=${userId}`)
  const coldSeeds = sampleColdStartSeeds()
  const run = await runPipeline(makeBaseOpts({ seedNames: coldSeeds, source: 'cold_start', userGenres: [] }))
  return withGather(composeResult(run, [run]))
}

/**
 * Kick off the far-pool fetch (listened genres → ≤FAR_TAG_CALLS Last.fm tag
 * lookups). Returned un-awaited so it overlaps the first-hop similarity
 * fetch. A fresh seed per build varies the tags batch to batch. Never rejects.
 */
function startFarFetch(supabase: SupabaseClient, userId: string, userGenres: string[]) {
  const start = Date.now()
  return loadListenedGenres(supabase, userId)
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

function sampleColdStartSeeds(): string[] {
  return shuffle([...coldStartData.seeds]).slice(0, 5).map((s) => s.name)
}
