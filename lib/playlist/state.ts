import type { SupabaseClient } from "@supabase/supabase-js"
import { updatesLeft, updatesUsed } from "@/lib/playlist/limit"
import { isPlaylistConfigured } from "@/lib/spotify/owner"

export interface PlaylistState {
  url: string | null
  weekly: boolean
  updatedAt: string | null
  /** The Feed has artists the playlist was not made from. */
  changed: boolean
  /** The artists the playlist was made from. */
  artistIds: string[]
  /** Updates left today; null when there is no limit. */
  updatesLeft: number | null
}

/** No saved list (a Feed that is being replaced) counts as new. Order alone does not. */
export function feedHasNew(user: { feed_artist_ids?: string[] | null; playlist_artist_ids?: string[] | null }): boolean {
  const inPlaylist = new Set(user.playlist_artist_ids)
  return !user.feed_artist_ids || user.feed_artist_ids.some((id) => !inPlaylist.has(id))
}

export const playlistUrl = (id: string) => `https://open.spotify.com/playlist/${id}`

/**
 * What the Feed strip and the Settings panel show; null hides both. Read apart
 * from getCachedUser on purpose: on a database without migration 0046 or 0047 only this
 * read fails, not every page.
 */
export async function getPlaylistState(supabase: SupabaseClient, userId: string): Promise<PlaylistState | null> {
  if (!isPlaylistConfigured()) return null
  const { data, error } = await supabase
    .from("users")
    .select("flipside_playlist_id, weekly_playlist_opt_in, weekly_playlist_updated_at, feed_artist_ids, playlist_artist_ids, playlist_day, playlist_day_count")
    .eq("id", userId)
    .maybeSingle()
  if (error) console.error(`[playlist] state read failed (are migrations 0046 and 0047 applied?) err="${error.message}"`)
  if (error || !data) return null
  return {
    // Only once songs are in: a playlist whose first fill failed is empty.
    url: data.flipside_playlist_id && data.weekly_playlist_updated_at ? playlistUrl(data.flipside_playlist_id) : null,
    weekly: !!data.weekly_playlist_opt_in,
    updatedAt: data.weekly_playlist_updated_at ?? null,
    changed: feedHasNew(data),
    artistIds: data.playlist_artist_ids ?? [],
    updatesLeft: updatesLeft(updatesUsed(data)),
  }
}

/** Midnight Eastern as a fixed UTC hour (summer time; in winter this is 11 pm the evening before). */
const EASTERN_MIDNIGHT_UTC = 4

/** The most recent start of `weekday` (0 = Sunday) in Eastern time. */
export function latestWeekday(now: Date, weekday: number): Date {
  const d = new Date(now.getTime() - EASTERN_MIDNIGHT_UTC * 3_600_000)
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - ((d.getUTCDay() - weekday + 7) % 7), EASTERN_MIDNIGHT_UTC))
}

export const WEDNESDAY = 3
export const THURSDAY = 4

/**
 * How many of `due` users this hourly run takes, so the work is spread evenly up to `lastHour` (UTC,
 * the last cron entry in vercel.json for that day). On any other day it takes them all.
 */
export function shareOf(due: number, now: Date, weekday: number, lastHour: number): number {
  const runsLeft = now.getUTCDay() === weekday ? Math.max(1, lastHour - now.getUTCHours() + 1) : 1
  return Math.ceil(due / runsLeft)
}
