import type { createServiceClient } from "@/lib/supabase/server"
import type { Track } from "@/lib/music-provider/types"
import { hasPlayablePreview } from "@/lib/recommendation/confirm-previews"
import type { UnseenRecommendation } from "@/lib/recommendation/feed-query"
import { liftArtistColor, type CardArtist } from "@/lib/cards/card-artist"
import { PreviewStore } from "@/lib/recommendation/preview-store"

type ArtistDataRow = {
  id?: string
  spotifyId?: string | null
  name?: string
  genres?: string[]
  imageUrl?: string | null
  popularity?: number
  topTracks?: Track[]
}

/** Rows missing essential artist data are never rendered. */
export function isRenderableRow(row: UnseenRecommendation): boolean {
  const a = row.artist_data as ArtistDataRow | null | undefined
  return !!(a?.id && a?.name)
}

/** Round-robin interleave by primary source artist so results aren't clustered. */
export function interleave(cards: CardArtist[]): CardArtist[] {
  const buckets = new Map<string, CardArtist[]>()
  for (const card of cards) {
    const key = card.why.sourceArtists[0] ?? "__none"
    if (!buckets.has(key)) buckets.set(key, [])
    buckets.get(key)!.push(card)
  }
  const groups = Array.from(buckets.values())
  const out: CardArtist[] = []
  let i = 0
  while (out.length < cards.length) {
    const g = groups[i % groups.length]
    if (g.length > 0) out.push(g.shift()!)
    i++
    if (groups.every((g) => g.length === 0)) break
  }
  return out
}

/**
 * Pure feed-card assembler. From unseen recommendation_cache rows (+ the
 * artist_tracks_cache rows for them, keyed by artist_id):
 *   1. drop rows missing artist id/name,
 *   2. prefer previews baked into artist_data (#134), fall back to the tracks
 *      cache for legacy rows written before the bake,
 *   3. lift `artist_data.artist_color` to `artistColor`,
 *   4. drop cards with no playable preview (never render a dead card).
 *
 * Cards keep the order of `rows`; the Feed's order is set once, when artists join its
 * list (lib/recommendation/feed-list.ts).
 */
export function assembleFeedCards(
  rows: UnseenRecommendation[],
  tracksByArtistId: Map<string, Track[]>,
): CardArtist[] {
  const cards: CardArtist[] = []
  for (const row of rows) {
    if (!isRenderableRow(row)) continue
    const a = row.artist_data as ArtistDataRow
    const why = (row.why ?? {}) as { sourceArtists?: string[]; genres?: string[]; outsideUsual?: unknown; played?: unknown }
    const baked = a.topTracks
    const topTracks = baked && baked.length > 0 ? baked : tracksByArtistId.get(row.artist_id) ?? []
    if (!hasPlayablePreview(topTracks)) continue
    cards.push({
      id: row.artist_id,
      spotifyId: a.spotifyId ?? null,
      name: a.name!,
      genres: a.genres ?? [],
      imageUrl: a.imageUrl ?? null,
      popularity: a.popularity ?? 0,
      topTracks,
      artistColor: liftArtistColor(a),
      why: {
        sourceArtists: why.sourceArtists ?? [],
        genres: why.genres ?? [],
        ...(typeof why.outsideUsual === "string" && why.outsideUsual ? { outsideUsual: why.outsideUsual } : {}),
        ...(why.played === true ? { played: true as const } : {}),
      },
    })
  }
  return cards
}

/**
 * Load the tracks-cache fallback for `rows` and assemble feed cards. A row's `spotifyId` is a copy
 * from when it was written; rows without one take the ID the nightly backfill has put on `artists`.
 */
export async function loadFeedCards(
  supabase: ReturnType<typeof createServiceClient>,
  rows: UnseenRecommendation[],
  /** Called when the preview-cache read failed and the cards that need it were left out (#284). */
  onPartial?: () => void,
): Promise<CardArtist[]> {
  const renderable = rows.filter(isRenderableRow)
  if (renderable.length === 0) return []
  // Only legacy rows without baked previews consult the tracks cache; when every
  // row is baked (#134) readForDisplay([]) skips the query entirely.
  const legacyIds = renderable
    .filter((r) => !((r.artist_data as ArtistDataRow).topTracks?.length))
    .map((r) => r.artist_id)
  const unlinkedIds = renderable.filter((r) => !(r.artist_data as ArtistDataRow).spotifyId).map((r) => r.artist_id)
  let readError: unknown
  const [tracksByArtistId, spotifyIds] = await Promise.all([
    new PreviewStore(supabase).readForDisplay(legacyIds).catch((err) => {
      readError = err
      return new Map<string, Track[]>()
    }),
    readSpotifyIds(supabase, unlinkedIds),
  ])
  const cards = assembleFeedCards(renderable, tracksByArtistId).map((c) => ({ ...c, spotifyId: c.spotifyId ?? spotifyIds.get(c.id) ?? null }))
  if (readError) {
    // Cards with baked previews still show; only when nothing can be shown is it an error (#284).
    if (cards.length === 0) throw readError
    console.error(`[feed-cards] preview cache read failed, ${legacyIds.length} legacy cards left out: ${readError instanceof Error ? readError.message : readError}`)
    onPartial?.()
  }
  return cards
}

/** artist_id → Spotify ID, for those that have one. A failed read leaves the cards on the search link. */
async function readSpotifyIds(
  supabase: ReturnType<typeof createServiceClient>,
  ids: string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map()
  const { data, error } = await supabase.from("artists").select("id, spotify_id").in("id", ids)
  if (error) console.error(`[feed-cards] spotify id read failed err="${error.message}"`)
  return new Map((data ?? []).flatMap((a) => (a.spotify_id ? [[a.id as string, a.spotify_id as string]] : [])))
}
