import { createServiceClient } from "@/lib/supabase/server"
import { liftArtistColor } from "@/lib/cards/card-artist"

export interface HistoryEntry {
  artist_id: string
  artist_data: {
    id: string
    name: string
    genres: string[]
    imageUrl: string | null
    popularity: number
  }
  score: number
  why: { sourceArtists: string[]; genres: string[]; friendBoost: string[] }
  artist_color: string | null
  seen_at: string
  signal: string
  bookmarked: boolean
}

/**
 * Seen recommendation_cache rows for `userId`, merged with feedback signal
 * and saves status.
 *
 * Fetches `limit + 1` rows so `hasMore` is exact at the boundary — a bare
 * `results.length === limit` heuristic reports hasMore=true even when the
 * page just returned was the last one, causing a spurious empty page
 * request from the client. See #C2 / app/api/history/route.ts history.
 *
 * Signal precedence: explicit feedback (thumbs_up/down) > permanent dismiss
 * (skip_at) > passive seen (skip). A user can't have both a feedback row and
 * a skip_at, but preferring feedback is the safe order.
 */
export async function getHistoryPage(
  supabase: ReturnType<typeof createServiceClient>,
  userId: string,
  { offset, limit }: { offset: number; limit: number }
): Promise<{ history: HistoryEntry[]; hasMore: boolean }> {
  const { data: seenRaw, error: seenErr } = await supabase
    .from("recommendation_cache")
    .select("artist_id, artist_data, score, why, seen_at, skip_at")
    .eq("user_id", userId)
    .not("seen_at", "is", null)
    .order("seen_at", { ascending: false })
    .range(offset, offset + limit)

  if (seenErr) throw seenErr

  const hasMore = (seenRaw ?? []).length > limit
  const seen = (seenRaw ?? []).slice(0, limit)
  const seenArtistIds = seen.map((r) => r.artist_id)

  if (seenArtistIds.length === 0) {
    return { history: [], hasMore: false }
  }

  const [{ data: feedback, error: feedbackErr }, { data: saves, error: savesErr }, { data: artists }] = await Promise.all([
    supabase
      .from("feedback")
      .select("artist_id, signal")
      .eq("user_id", userId)
      .is("deleted_at", null)
      .in("artist_id", seenArtistIds),
    supabase
      .from("saves")
      .select("artist_id")
      .eq("user_id", userId)
      .in("artist_id", seenArtistIds),
    // The snapshot predates a later-filled picture and colour (#167).
    supabase.from("artists").select("id, image_url, artist_color").in("id", seenArtistIds),
  ])

  // Unread ratings would show every liked or passed artist as "Skipped" (#249).
  if (feedbackErr) throw feedbackErr
  if (savesErr) throw savesErr

  const feedbackMap = new Map<string, string>()
  for (const f of feedback ?? []) {
    feedbackMap.set(f.artist_id, f.signal)
  }

  const artistMap = new Map((artists ?? []).map((a) => [a.id as string, a]))

  const savedSet = new Set((saves ?? []).map((s) => s.artist_id))

  const history = seen.map((rec) => {
    const feedbackSignal = feedbackMap.get(rec.artist_id as string)
    const signal = feedbackSignal
      ? feedbackSignal
      : rec.skip_at
        ? "dismissed"
        : "skip"
    const artist = artistMap.get(rec.artist_id as string)
    const snapshot = pickHistoryArtist(rec.artist_data)
    return {
      artist_id: rec.artist_id,
      // Only the keys HistoryEntry declares: the stored blob (tracks etc.)
      // would otherwise ride along in the RSC payload and /api/history.
      artist_data: snapshot && { ...snapshot, imageUrl: snapshot.imageUrl || artist?.image_url || null },
      score: rec.score,
      why: rec.why,
      artist_color: artist?.artist_color ?? liftArtistColor(rec.artist_data),
      seen_at: rec.seen_at,
      signal,
      bookmarked: savedSet.has(rec.artist_id),
    } as HistoryEntry
  })

  return { history, hasMore }
}

function pickHistoryArtist(data: unknown): HistoryEntry["artist_data"] | null {
  if (!data || typeof data !== "object") return data as null
  const { id, name, genres, imageUrl, popularity } = data as HistoryEntry["artist_data"]
  return { id, name, genres, imageUrl, popularity }
}
