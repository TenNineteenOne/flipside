import type { SupabaseClient } from "@supabase/supabase-js"
import { isPlaylistConfigured } from "@/lib/spotify/owner"

export interface PlaylistState {
  url: string | null
  weekly: boolean
  updatedAt: string | null
}

export const playlistUrl = (id: string) => `https://open.spotify.com/playlist/${id}`

/**
 * What the Feed strip and the Settings panel show; null hides both. Read apart
 * from getCachedUser on purpose: on a database without migration 0046 only this
 * read fails, not every page.
 */
export async function getPlaylistState(supabase: SupabaseClient, userId: string): Promise<PlaylistState | null> {
  if (!isPlaylistConfigured()) return null
  const { data, error } = await supabase
    .from("users")
    .select("flipside_playlist_id, weekly_playlist_opt_in, weekly_playlist_updated_at")
    .eq("id", userId)
    .maybeSingle()
  if (error) console.error(`[playlist] state read failed (is migration 0046 applied?) err="${error.message}"`)
  if (error || !data) return null
  return {
    // Only once songs are in: a playlist whose first fill failed is empty.
    url: data.flipside_playlist_id && data.weekly_playlist_updated_at ? playlistUrl(data.flipside_playlist_id) : null,
    weekly: !!data.weekly_playlist_opt_in,
    updatedAt: data.weekly_playlist_updated_at ?? null,
  }
}

/** The most recent Friday, 00:00 UTC (today, if it is Friday). */
export function latestFriday(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - ((now.getUTCDay() + 2) % 7)))
}
