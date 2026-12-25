/**
 * Outside picks: the Feed cards from outside someone's usual (#205, #242, #302). Two pools feed them: the far pool
 * (genre territory they have not touched, `far-picks.ts`) and the adjacent bleed (neighbours of their genres). This
 * module fetches, gates (through the caller's `resolve`), scores, merges and caps both, owns their wait budgets and
 * timings, and the owner rule (#242): at most 10 outside cards per build, or 5 for someone whose listening history we
 * know. It answers two questions: the top for this run (`pick`), and what to try late when outside cards found no
 * preview (`late`).
 */
import type { Artist } from '@/lib/music-provider/types'
import { normalizeGenre } from '@/lib/genre/normalize'
import { adjacentGenres } from '@/lib/genre/adjacency'
import type { PassCut } from '@/lib/taste-signals/pass-cut'
import { withoutCut } from '@/lib/taste-signals/pass-cut'
import { withinBudget } from '@/lib/within-budget'
import { UNDERGROUND_MAX_POPULARITY, type BuildResult, type ScoredArtist } from './types'
import { applyClusterCap, CLUSTER_CAP_PCT } from './cluster-cap'
import type { FarName } from './far-picks'
import { bleedScore } from './score'
import { shuffle } from './window'

/** Slots of a 20-item feed for picks from outside the user's usual. */
const EXPLORE_SLOTS = 10
/** Fewer for someone whose listening history we know: half a feed of strangers read as "not me" (#242). */
const EXPLORE_SLOTS_WITH_HISTORY = 5
/** Longest the bleed step waits on the far pool (tier 1 waits with it only when the first three can't go out early, #163); past it this run's bleed is adjacent-only. */
export const FAR_WAIT_BUDGET_MS = 1500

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

  let failedTags = 0
  const fetchResults = await Promise.all(
    sampled.map(async (tag) => ({
      tag,
      // A tag Last.fm failed on adds no names to this pool (it is not cached); the others still do (#352).
      names: await opts.fetchTagArtists(tag).catch((err) => {
        failedTags++
        console.error(`[engine] tag_fail tag="${tag}" err=${err instanceof Error ? err.message : err}`)
        return [] as string[]
      }),
    }))
  )
  // An empty bleed is fine for the build, but an outage must show in the log (#352).
  if (failedTags === sampled.length) console.error(`[engine] bleed_pool_down tags=${sampled.length}`)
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
      why: { sourceArtists: tag ? [tag] : [], genres: artist.genres.slice(0, 2) },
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
      why: { sourceArtists: [label], genres: artist.genres.slice(0, 2), outsideUsual: label },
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

/**
 * The far and adjacent artists a build did not offer (#302): all that are not in `used`, best score first, under the
 * underground limit. A pool's merge can leave some out (slots used up, a base too short for them, or the 25% genre
 * cap swapping them out). Reads the pools that are already being fetched, so it makes no new Last.fm call.
 */
export async function bleedLeftovers(used: Set<string>, opts: AugmentAdjacentOpts): Promise<ScoredArtist[]> {
  const lists = [
    opts.far ? await farCandidates(opts.far, opts) : [],
    opts.userGenres.length > 0 ? await adjacentCandidates([], opts) : [],
  ]
  const seen = new Set(used)
  return lists
    .flat()
    .sort((a, b) => b.score - a.score)
    .filter((c) => {
      if (seen.has(c.artist.id)) return false
      if (opts.undergroundMode && (c.artist.popularity ?? 0) > UNDERGROUND_MAX_POPULARITY) return false
      seen.add(c.artist.id)
      return true
    })
}


export interface OutsidePicksInput {
  /** The run's source, for the log lines. */
  source: string
  userGenres: string[]
  /** Medium adjacency too (many selected genres). */
  adaptiveBroadening: boolean
  /** Someone whose listening history we know: 5 outside cards, not 10 (#242). */
  withHistory: boolean
  popularityCurve: number
  undergroundMode?: boolean
  /** The far names, fetched once per build and shared by its soften runs. Never rejects. `ms` = the fetch's wall-clock. */
  farNames?: Promise<{ names: FarName[]; ms: number }>
  /** When the far fetch started (Date.now()), so a timed-out run can still report `farMs`. */
  farStartedAt?: number
  /** Names the primary resolve already covers: the adjacent resolve skips them. */
  primaryNames: string[]
  /** Names → gated artists, keyed by input name. May reject. */
  resolve: (names: string[], pool: 'far' | 'bleed') => Promise<Map<string, Artist>>
  fetchTagArtists: (tag: string) => Promise<string[]>
}

export interface OutsidePicks {
  /**
   * The top for this run: `base` with the outside picks merged in past its first three, then the 25% genre cap
   * (swapping with the rest of `pool`, best first). Waits for the pools at most FAR_WAIT_BUDGET_MS. Call once.
   */
  pick(base: ScoredArtist[], pool: ScoredArtist[], passCut: PassCut): Promise<ScoredArtist[]>
  /**
   * After the run wrote `wrote` (of `ordered`, the top then the rest of the pool) and the Feed still has `room`: how
   * many outside cards to add (`need`, never more than `pick` planned and did not land) and the artists to try for them
   * (`tried`, the pools' leftovers, a genre at the 25% cap last, scored below every card written, best first). Takes the
   * pools as they have settled by now, without waiting.
   */
  late(o: { ordered: ScoredArtist[]; wrote: ScoredArtist[]; room: number; target: number; written: (id: string) => boolean }): Promise<{ need: number; tried: ScoredArtist[] }>
  /** Timings so far, for gen-timing. */
  metrics(): Pick<BuildResult['metrics'], 'farMs' | 'farWaitMs' | 'farTimedOut' | 'bleedMs' | 'bleedTimedOut'>
}

const isOutside = (s: ScoredArtist) => s.source === 'far_pool' || s.source === 'adjacent_bleed'
const genreOf = (s: ScoredArtist) => s.artist.genres[0] ?? 'unknown'

/**
 * Start both pools now (they need only the user's genres, the far names and the gate), alongside the primary resolve,
 * so only a pool slower than the whole primary path can hold the pick up.
 */
export function startOutsidePicks(o: OutsidePicksInput): OutsidePicks {
  const { source, userGenres } = o
  const farLabels = new Map<string, string>()
  let farMs: number | undefined
  let farWaitMs: number | undefined
  let farTimedOut = false
  let bleedMs: number | undefined
  let bleedTimedOut = false

  const farResolved: Promise<Map<string, Artist> | null> | null = o.farNames
    ? o.farNames.then(async ({ names, ms }) => {
        farMs = ms
        for (const f of names) farLabels.set(f.name.toLowerCase(), f.label)
        if (names.length === 0) return null
        return o.resolve(names.map((f) => f.name), 'far')
      }).catch((err) => {
        console.error(`[engine] far_resolve_fail source=${source} err=${err instanceof Error ? err.message : err}`)
        return null
      })
    : null
  // Gated and rehydrated like the primary, so a bleed pick with a cached preview (or a fresh negative) never re-hits iTunes.
  const bleedStart = Date.now()
  const bleedPool = userGenres.length > 0
    ? fetchAdjacentPool({
        userGenres,
        adaptiveBroadening: o.adaptiveBroadening,
        fetchTagArtists: o.fetchTagArtists,
        resolveArtists: (names) => o.resolve(names, 'bleed'),
      // The primary resolve already covers these names; scoring drops any the base holds anyway. (Not the
      // secondary/round-robin tail: those may never reach the feed, and skipping them would thin the bleed.)
      }, new Set(o.primaryNames.map((n) => n.toLowerCase())))
        // A failed resolve is an empty bleed, never a failed build: pick (tier 1) and late (runSecondary) read this (#349).
        .catch((err) => {
          console.error(`[engine] bleed_pool_fail source=${source} err=${err instanceof Error ? err.message : err}`)
          return null
        })
        .finally(() => { bleedMs = Date.now() - bleedStart })
    : null

  /** Cards from outside the user's usual a build may write, in all tiers together (#242). */
  const slots = o.withHistory ? EXPLORE_SLOTS_WITH_HISTORY : EXPLORE_SLOTS
  const active = userGenres.length > 0 || farResolved !== null
  const base = { userGenres, popularityCurve: o.popularityCurve, undergroundMode: o.undergroundMode, slots }
  let passCut: PassCut | undefined
  let planned = 0

  return {
    async pick(baseTop, pool, cut) {
      passCut = cut
      let top = baseTop
      if (active) {
        const augmentStart = Date.now()
        top = await augmentWithAdjacent(baseTop, {
          ...base,
          passCut,
          // Read only when the far pool leaves slots open; together the two waits stay within FAR_WAIT_BUDGET_MS of
          // the bleed-step start.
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

      // 25% cluster cap (M2): greedyPickTop's soft penalty nudges diversity, but a high-signal user with one dominant
      // genre can still exceed the budget. After the merge (its picks often share an adjacent tag), by swapping
      // over-budget picks with the best remaining pool tail whose primary genre is under-cap.
      const topIds = new Set(top.map((s) => s.artist.id))
      const capStats = applyClusterCap(top, pool.filter((s) => !topIds.has(s.artist.id)), genreOf)
      console.log(
        `[engine] cluster-cap source=${source} swaps=${capStats.swaps} ` +
        `topGenre=${capStats.topGenre} topShare=${capStats.topShare.toFixed(2)}`
      )
      planned = top.filter(isOutside).length // after the cap swap
      return top
    },

    // A far or adjacent pick that finds no preview is replaced (#302), from the artists that found no place: those past
    // the slots, a short base's surplus, a base of three or fewer, and those the 25% cap swapped out. Only when the Feed
    // is short, and never more than were planned, so a build with every preview writes what it always did.
    async late({ ordered, wrote, room, target, written }) {
      const need = Math.min(room, planned - wrote.filter(isOutside).length)
      if (need <= 0 || !active) return { need: 0, tried: [] }
      const counts = new Map<string, number>()
      for (const w of wrote) counts.set(genreOf(w), (counts.get(genreOf(w)) ?? 0) + 1)
      const lowest = Math.min(...(wrote.length > 0 ? wrote : ordered).map((s) => s.score))
      const limit = Math.ceil(target * CLUSTER_CAP_PCT)
      // Pools that missed their wait are used if they have arrived since: `0` takes what has settled, without waiting.
      const late = (await bleedLeftovers(new Set(ordered.map((s) => s.artist.id)), {
        ...base,
        passCut,
        adjacentPool: bleedPool ? () => withinBudget(bleedPool, 0).then((r) => r ?? null) : undefined,
        far: farResolved
          ? { resolved: withinBudget(farResolved, 0).then((r) => r ?? null), labelOf: (name) => farLabels.get(name.toLowerCase()) }
          : undefined,
      })).filter((r) => !written(r.artist.id))
      const reserve: ScoredArtist[] = []
      const over: ScoredArtist[] = []
      for (const r of late) {
        if ((counts.get(genreOf(r)) ?? 0) >= limit) { over.push(r); continue }
        counts.set(genreOf(r), (counts.get(genreOf(r)) ?? 0) + 1) // counted as taken, so one genre cannot fill the list
        reserve.push(r)
      }
      // Late cards sit below every card this build wrote, best first.
      const tried = [...reserve, ...over].slice(0, target).map((r, i) => ({ ...r, score: lowest - (i + 1) * 1e-9 }))
      return { need, tried }
    },

    metrics: () => ({
      ...(farMs !== undefined ? { farMs } : {}),
      ...(farWaitMs !== undefined ? { farWaitMs } : {}),
      ...(farTimedOut ? { farTimedOut } : {}),
      ...(bleedTimedOut ? { bleedTimedOut } : {}),
      bleedMs,
    }),
  }
}
