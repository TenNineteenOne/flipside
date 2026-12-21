/**
 * Which artists a user's listening history says they like, and how a Feed build draws seeds
 * from them. Pure: lib/history/pull.ts does the I/O.
 */
import { artistNameKey } from "@/lib/artist-identity/name-key"
import { allLeavesWithAnchor } from "@/lib/genre/adjacency"
import { normalizeGenre } from "@/lib/genre/normalize"
import type { SourceStatus } from "./source-status"

/** One artist from a source: plays over a lifetime, the past year, and about the last six months. */
export interface SourcePlays {
  name: string
  plays?: number
  year?: number
  recent?: number
  genres?: string[]
}

export interface LikedArtist {
  name: string
  plays: number
  /** How much they play this artist now (`currentScore`); 0 for an old favourite, which is known but not a starting artist. */
  score: number
  /** Genre-picker tags only. */
  genres: string[]
}

export interface StoredTaste extends SourceStatus {
  liked: LikedArtist[]
}

/** Enough lifetime plays to be an artist the user knows well. */
const LIKED_PLAYS = 100
/** The same for a light listener: near the top of their own list, and not a one-off. */
const TOP_RANK = 20
const TOP_MIN_PLAYS = 25
/** The most-played artists of the past year, recent months first, are the favourites that steer the Feed. */
const CURRENT_FAVOURITES = 50
const CURRENT_MIN_PLAYS = 5
const GENRES_PER_ARTIST = 3

/** What scrobblers write when they don't know the artist. */
const NOT_ARTISTS = new Set(["various artists", "[unknown]", "unknown artist"])

/** Plays in the past year, with the last six months counting three times. */
const currentScore = (a: SourcePlays) => Math.max(a.year ?? 0, a.recent ?? 0) + 2 * (a.recent ?? 0)

export function likedArtists(all: SourcePlays[]): LikedArtist[] {
  const artists = all.filter((a) => !NOT_ARTISTS.has(a.name.toLowerCase()))
  const top = (list: SourcePlays[], n: number, count: (a: SourcePlays) => number) =>
    new Set([...list].sort((a, b) => count(b) - count(a)).slice(0, n))
  const topAllTime = top(artists, TOP_RANK, (a) => a.plays ?? 0)
  const current = top(
    artists.filter((a) => Math.max(a.year ?? 0, a.recent ?? 0) >= CURRENT_MIN_PLAYS),
    CURRENT_FAVOURITES,
    currentScore,
  )

  return artists.flatMap((a) => {
    const plays = Math.max(a.plays ?? 0, a.year ?? 0, a.recent ?? 0)
    const known = plays >= LIKED_PLAYS || (topAllTime.has(a) && plays >= TOP_MIN_PLAYS)
    if (!known && !current.has(a)) return []
    return [{ name: a.name, plays, score: current.has(a) ? currentScore(a) : 0, genres: pickerTags(a.genres ?? []) }]
  })
}

let tagByKey: Map<string, string> | undefined

/** The genre-picker tags among an artist's raw genres. */
export function pickerTags(genres: string[]): string[] {
  tagByKey ??= new Map(allLeavesWithAnchor().map((l) => [normalizeGenre(l.lastfmTag), l.lastfmTag]))
  const tags = genres.map((g) => tagByKey!.get(normalizeGenre(g))).filter((t): t is string => !!t)
  return [...new Set(tags)].slice(0, GENRES_PER_ARTIST)
}

/** Both sources as one list. The same play may be in both, so counts take the higher, never the sum. */
export function mergeLiked(...tastes: Array<StoredTaste | null | undefined>): LikedArtist[] {
  const byName = new Map<string, LikedArtist>()
  for (const stored of tastes.flatMap((t) => t?.liked ?? [])) {
    // Rows from before scores had `recent` (six-month plays) instead; the next refresh replaces them.
    const a = { ...stored, score: stored.score ?? (stored as { recent?: number }).recent ?? 0 }
    const key = artistNameKey(a.name)
    const b = byName.get(key)
    byName.set(key, b
      ? {
          name: b.name,
          plays: Math.max(a.plays, b.plays),
          score: Math.max(a.score, b.score),
          genres: b.genres.length > 0 ? b.genres : a.genres,
        }
      : { name: a.name, plays: a.plays, score: a.score, genres: a.genres })
  }
  return [...byName.values()]
}

/** Favourites the user plays now. */
export const currentFavourites = (liked: LikedArtist[]): LikedArtist[] => liked.filter((a) => a.score > 0)

/** Weighted draw without replacement: twice the count, twice the odds of going first. */
function draw(artists: LikedArtist[], count: (a: LikedArtist) => number): LikedArtist[] {
  return artists
    .map((a) => ({ a, key: -Math.log(1 - Math.random()) / count(a) }))
    .sort((x, y) => x.key - y.key)
    .map(({ a }) => a)
}

/** `n` seeds: current favourites first, old ones only for what those leave empty. */
export function sampleHistorySeeds(liked: LikedArtist[], n: number): string[] {
  const old = liked.filter((a) => a.score === 0)
  return [...draw(currentFavourites(liked), (a) => a.score), ...draw(old, (a) => a.plays)].slice(0, n).map((a) => a.name)
}

/** The user's picked genres, topped up to `min` from what they play now, then from old favourites. Picked ones are never dropped. */
export function fillGenres(selected: string[], liked: LikedArtist[], min: number): string[] {
  if (selected.length >= min) return selected
  const ranked = (artists: LikedArtist[], count: (a: LikedArtist) => number) => {
    const weight = new Map<string, number>()
    for (const a of artists) for (const g of a.genres) weight.set(g, (weight.get(g) ?? 0) + Math.sqrt(count(a)))
    return [...weight].sort((a, b) => b[1] - a[1]).map(([g]) => g)
  }
  const have = new Set(selected.map(normalizeGenre))
  const played = [...new Set([...ranked(currentFavourites(liked), (a) => a.score), ...ranked(liked, (a) => a.plays)])]
  const extra = played.filter((g) => !have.has(normalizeGenre(g)))
  return [...selected, ...extra.slice(0, min - selected.length)]
}
