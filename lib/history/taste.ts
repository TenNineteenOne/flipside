/**
 * Which artists a user's listening history says they like, and how a Feed build draws seeds
 * from them. Pure: lib/history/pull.ts does the I/O.
 */
import { artistNameKey } from "@/lib/artist-identity/name-key"
import { allLeavesWithAnchor } from "@/lib/genre/adjacency"
import { normalizeGenre } from "@/lib/genre/normalize"
import type { SourceStatus } from "./source-status"

/** One artist from a source: lifetime plays, and plays over about the last six months. */
export interface SourcePlays {
  name: string
  plays?: number
  recent?: number
  genres?: string[]
}

export interface LikedArtist {
  name: string
  plays: number
  /** Plays in about six months; 0 unless that alone makes them a current favourite. */
  recent: number
  /** A lifetime favourite. */
  allTime: boolean
  /** Genre-picker tags only. */
  genres: string[]
}

export interface StoredTaste extends SourceStatus {
  liked: LikedArtist[]
}

/** Enough lifetime plays to count on their own. */
const LIKED_PLAYS = 100
/** A light listener's favourites: near the top of their own list, and not a one-off. */
const TOP_RANK = 20
const TOP_MIN_PLAYS = 25
const RECENT_MIN_PLAYS = 10
const GENRES_PER_ARTIST = 3

/** What scrobblers write when they don't know the artist. */
const NOT_ARTISTS = new Set(["various artists", "[unknown]", "unknown artist"])

export function likedArtists(all: SourcePlays[]): LikedArtist[] {
  const artists = all.filter((a) => !NOT_ARTISTS.has(a.name.toLowerCase()))
  const top = (count: (a: SourcePlays) => number) =>
    new Set([...artists].sort((a, b) => count(b) - count(a)).slice(0, TOP_RANK))
  const topAllTime = top((a) => a.plays ?? 0)
  const topRecent = top((a) => a.recent ?? 0)

  return artists.flatMap((a) => {
    const plays = a.plays ?? 0
    const allTime = plays >= LIKED_PLAYS || (topAllTime.has(a) && plays >= TOP_MIN_PLAYS)
    const recent = topRecent.has(a) && (a.recent ?? 0) >= RECENT_MIN_PLAYS ? a.recent! : 0
    if (!allTime && recent === 0) return []
    return [{ name: a.name, plays: Math.max(plays, recent), recent, allTime, genres: pickerTags(a.genres ?? []) }]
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
  for (const a of tastes.flatMap((t) => t?.liked ?? [])) {
    const key = artistNameKey(a.name)
    const b = byName.get(key)
    byName.set(key, b
      ? {
          name: b.name,
          plays: Math.max(a.plays, b.plays),
          recent: Math.max(a.recent, b.recent),
          allTime: a.allTime || b.allTime,
          genres: b.genres.length > 0 ? b.genres : a.genres,
        }
      : a)
  }
  return [...byName.values()]
}

/** Weighted draw without replacement. The square root keeps one 5,000-play artist from taking over. */
function draw(artists: LikedArtist[], count: (a: LikedArtist) => number): LikedArtist[] {
  return artists
    .map((a) => ({ a, key: -Math.log(1 - Math.random()) / Math.sqrt(count(a)) }))
    .sort((x, y) => x.key - y.key)
    .map(({ a }) => a)
}

/** `n` seeds, about a third of them current favourites; either kind covers for the other. */
export function sampleHistorySeeds(liked: LikedArtist[], n: number): string[] {
  const recent = draw(liked.filter((a) => a.recent > 0), (a) => a.recent).slice(0, Math.round(n / 3))
  const rest = draw(liked.filter((a) => a.allTime && !recent.includes(a)), (a) => a.plays)
  const spare = draw(liked.filter((a) => !a.allTime && !recent.includes(a)), (a) => a.recent)
  return [...recent, ...rest, ...spare].slice(0, n).map((a) => a.name)
}

/** The user's picked genres, topped up to `min` from what they play. Picked ones are never dropped. */
export function fillGenres(selected: string[], liked: LikedArtist[], min: number): string[] {
  if (selected.length >= min) return selected
  const weight = new Map<string, number>()
  for (const a of liked) for (const g of a.genres) weight.set(g, (weight.get(g) ?? 0) + Math.sqrt(a.plays))
  const have = new Set(selected.map(normalizeGenre))
  const extra = [...weight].filter(([g]) => !have.has(normalizeGenre(g))).sort((a, b) => b[1] - a[1]).map(([g]) => g)
  return [...selected, ...extra.slice(0, min - selected.length)]
}
