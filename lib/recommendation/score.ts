/** How an artist scores: popularity tier, seed relevance, the underground and pass cuts. Pure, no network. */
import type { Artist } from '@/lib/music-provider/types'
import type { ScoredArtist } from './types'
import { withCut, type PassCut } from '@/lib/taste-signals/pass-cut'

/** Soft penalty applied to candidates whose popularity > 50. */
const ADVENTUROUS_MAINSTREAM_PENALTY = 0.08
/** Score = popularity tier × POPULARITY_WEIGHT + seed relevance × RELEVANCE_WEIGHT. */
const POPULARITY_WEIGHT = 0.8
const RELEVANCE_WEIGHT = 0.2
/** Source bonus for adjacent-bleed picks over same-formula main-pool scoring. */
const ADJACENT_BLEED_BONUS = 0.08

/**
 * Return the popularity-tier multiplier for a Spotify popularity value (0–100).
 * `curveK` is the base of the exponential (users.popularity_curve). Smaller =
 * steeper = stronger obscurity preference. Defaults to 0.95 for callers that
 * haven't been plumbed through yet.
 */
export function tierMultiplier(popularity: number, curveK = 0.95): number {
  return Math.pow(curveK, popularity)
}

/** What a build's scoring depends on. */
interface ScoreOpts {
  popularityCurve: number
  undergroundMode?: boolean
  passCut?: PassCut
}

/** Same formula for far and adjacent picks: main-pool scoring at a fixed relevance, plus the bleed bonus. */
export function bleedScore(artist: Artist, opts: ScoreOpts): number {
  const tier = tierMultiplier(artist.popularity, opts.popularityCurve)
  const discoveryPenalty = opts.undergroundMode ? Math.pow((100 - artist.popularity) / 100, 2) : 1
  const baseScore = tier * POPULARITY_WEIGHT + 0.3 * RELEVANCE_WEIGHT
  const mainstreamPenalty = artist.popularity > 50 ? ADVENTUROUS_MAINSTREAM_PENALTY : 0
  return withCut(baseScore * discoveryPenalty + ADJACENT_BLEED_BONUS - mainstreamPenalty, opts.passCut?.(artist.name))
}

/**
 * The scorer of one build: shared by the primary pool, the backfill reserve and the secondary pass so all three are
 * ranked on the same scale. `played` = lower-case names of artists the user plays a lot; a card whose first two source
 * artists are all among them says so.
 */
export function makeScorer({ popularityCurve, undergroundMode, passCut, played }: ScoreOpts & { played: Set<string> }) {
  return (artist: Artist, seedArtists: string[], src: string): ScoredArtist => {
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
}
