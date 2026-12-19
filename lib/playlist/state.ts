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
