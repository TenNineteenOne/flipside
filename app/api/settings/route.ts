import { LASTFM_USERNAME_RE, MAX_SELECTED_GENRES, STATSFM_USERNAME_RE, type SettingsPatch } from "@/lib/settings/patch-settings"
import { revalidatePath } from "next/cache"
import { createServiceClient } from "@/lib/supabase/server"
import { apiError, apiUnauthorized, dbError } from "@/lib/errors"
import { isMusicPlatform } from "@/lib/music-links"
import { decryptUsername, encryptUsername } from "@/lib/crypto/username"
import { withAuthedJsonRoute } from "@/lib/api/with-authed-route"
import { isFameLevel } from "@/lib/settings/fame"
import { pullHistory } from "@/lib/history/pull"
import type { ListenSource } from "@/lib/history/ingest"
import type { SourceStatus } from "@/lib/history/source-status"

/** A history pull goes on after the response. */
export const maxDuration = 300

/**
 * Retired settings (#205 fame_level replaced the first four; Wander farther is
 * always on). A patch carrying any of them is rejected whole, so a
 * stale client finds out instead of silently saving nothing.
 */
const RETIRED_KEYS = ["playThreshold", "popularityCurve", "undergroundMode", "deepDiscovery", "adventurous"] as const

/** The stored username, or null when there is none or its key is gone. */
function readable(stored: string | null | undefined): string | null {
  try {
    return decryptUsername(stored)
  } catch {
    return null
  }
}

export const PATCH = withAuthedJsonRoute(async ({ userId, body: rawBody }) => {
  const body = rawBody as SettingsPatch

  const update: Record<string, unknown> = {}
  const connected: Array<{ source: ListenSource; stored: string }> = []
  const supabase = createServiceClient()
  /** A changed username drops the old one's favourites; re-sending the saved one changes nothing. */
  const setUsername = async (source: ListenSource, username: string): Promise<Response | null> => {
    const column = `${source}_username`
    const { data, error } = await supabase.from("users").select(column).eq("id", userId).maybeSingle()
    if (error) return dbError(error, "settings/read-username")
    if (username && username === readable((data as Record<string, string | null> | null)?.[column])) return null
    const stored = encryptUsername(username || null)
    update[column] = stored
    update[`${source}_taste`] = null
    if (stored) connected.push({ source, stored })
    return null
  }

  const retired = RETIRED_KEYS.find((k) => (body as Record<string, unknown>)[k] !== undefined)
  if (retired) return apiError(`${retired} is no longer a setting`, 400)

  if (body.fameLevel !== undefined) {
    if (!isFameLevel(body.fameLevel)) return apiError("fameLevel must be an integer between 0 and 4", 400)
    update.fame_level = body.fameLevel
  }

  if (body.lastfmUsername !== undefined) {
    if (typeof body.lastfmUsername !== "string") return apiError("Invalid Last.fm username format", 400)
    const lfmUsername = body.lastfmUsername.trim()
    if (lfmUsername && !LASTFM_USERNAME_RE.test(lfmUsername)) {
      return apiError("Invalid Last.fm username format", 400)
    }
    const failed = await setUsername("lastfm", lfmUsername)
    if (failed) return failed
  }

  if (body.statsfmUsername !== undefined) {
    if (typeof body.statsfmUsername !== "string") return apiError("Invalid stats.fm username format", 400)
    const sfmUsername = body.statsfmUsername.trim()
    if (sfmUsername && !STATSFM_USERNAME_RE.test(sfmUsername)) {
      return apiError("Invalid stats.fm username format", 400)
    }
    const failed = await setUsername("statsfm", sfmUsername)
    if (failed) return failed
  }

  if (body.selectedGenres !== undefined) {
    if (!Array.isArray(body.selectedGenres) || body.selectedGenres.length > MAX_SELECTED_GENRES) {
      return apiError(`selectedGenres must be an array of up to ${MAX_SELECTED_GENRES} tags`, 400)
    }
    // Postgres text cannot hold NUL.
    if (body.selectedGenres.some((g) => typeof g === "string" && g.includes("\0"))) {
      return apiError("selectedGenres contains an invalid character", 400)
    }
    update.selected_genres = [...new Set(body.selectedGenres.filter((g) => typeof g === "string" && g.length > 0 && g.length <= 80))]
  }

  if (body.preferredMusicPlatform !== undefined) {
    if (!isMusicPlatform(body.preferredMusicPlatform)) {
      return apiError("Invalid preferredMusicPlatform", 400)
    }
    update.preferred_music_platform = body.preferredMusicPlatform
  }

  if (body.weeklyPlaylist !== undefined) {
    if (typeof body.weeklyPlaylist !== "boolean") return apiError("weeklyPlaylist must be a boolean", 400)
    update.weekly_playlist_opt_in = body.weeklyPlaylist
  }

  if (body.onboardingCompleted === true) {
    update.onboarding_completed_at = new Date().toISOString()
  }


  if (Object.keys(update).length === 0) {
    if (body.lastfmUsername !== undefined || body.statsfmUsername !== undefined) return Response.json({ success: true })
    return apiError("No valid fields to update", 400)
  }

  const { data: updated, error } = await supabase.from("users").update(update).eq("id", userId).select("id")

  if (error) return dbError(error, "settings/update")
  // Zero rows: the JWT outlived its users row (deleted account). Don't report success.
  if (!updated?.length) return apiUnauthorized()

  // Server Component for /settings reads users.* as initial form props; force a
  // re-render so navigating back doesn't resurrect stale toggle/slider values.
  revalidatePath("/settings")

  // The Feed queue is left alone on purpose: genres and fame count from the next build (#294).

  if (connected.length === 0) return Response.json({ success: true })
  const history: Partial<Record<ListenSource, SourceStatus>> = {}
  await Promise.all(connected.map(async ({ source, stored }) => {
    const pulled = await pullHistory(supabase, userId, source, stored, "connect")
    if (typeof pulled !== "string") history[source] = pulled
  }))
  return Response.json({ success: true, history })
})
