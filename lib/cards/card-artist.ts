import type { ArtistWithTracks, Track } from "@/lib/music-provider/types"

/**
 * The one shape every Feed artist card renders from. Built server-side by
 * `lib/cards/feed-cards.ts` and passed straight to the Feed card components
 * — no client-side adapters.
 *
 * `id` is the internal artist UUID (= recommendation_cache.artist_id /
 * artists.id).
 */
export interface CardArtist extends ArtistWithTracks {
  /**
   * Stored colour exactly as persisted (may be null, invalid or the
   * `#8b5cf6` sentinel). Resolve for display with `resolveArtistColor`.
   */
  artistColor: string | null
  /** Why this card was picked. Empty arrays when there's no provenance. */
  why: CardWhy
}

export interface CardWhy {
  sourceArtists: string[]
  genres: string[]
  /** Set only on far-pool (Wander farther) picks: the genre they came from. */
  outsideUsual?: string
  /** The source artists come from the user's listening history. */
  played?: true
}

/**
 * Lift the extracted colour out of a recommendation_cache `artist_data` blob
 * (written there by POST /api/recommendations/generate). null when absent.
 */
export function liftArtistColor(artistData: unknown): string | null {
  const c = (artistData as { artist_color?: unknown } | null | undefined)?.artist_color
  return typeof c === "string" ? c : null
}

/** The previews a card lists, at most three. The Spotify playlist holds the same ones. */
export function shownTracks(tracks: Track[]): Track[] {
  return tracks.filter((t) => t.previewUrl).slice(0, 3)
}
