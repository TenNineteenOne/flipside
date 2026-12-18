import { withAuthedCsrfRoute } from "@/lib/api/with-authed-route"
import { claimCooldown } from "@/lib/cooldown"
import { apiError } from "@/lib/errors"
import { assemblePlaylist } from "@/lib/playlist/assemble"
import { isPlaylistConfigured } from "@/lib/spotify/owner"

export const maxDuration = 120

/** Every user shares one unpublished Spotify quota. Longer than any run, so it is also the per-user lock. */
const PLAYLIST_COOLDOWN_MS = 10 * 60_000

const FAILURES = {
  empty_feed: [409, "Your Feed is empty. Load more artists first."],
  no_matches: [422, "None of these songs were found on Spotify. Try again with new artists."],
  grant: [503, "Spotify playlists are unavailable right now."],
  busy: [503, "Spotify is busy. Try again later."],
  failed: [502, "Couldn't update your playlist. Try again."],
} as const

export const POST = withAuthedCsrfRoute(async ({ userId, supabase }) => {
  if (!isPlaylistConfigured()) return apiError("Spotify playlists are not set up", 503)
  if ((await claimCooldown(supabase, userId, "playlist_requested_at", PLAYLIST_COOLDOWN_MS)) === "cooling") {
    return apiError("Your playlist was just updated. Try again in a few minutes.", 429)
  }
  const result = await assemblePlaylist(supabase, userId)
  if (result.ok) {
    return Response.json({ playlistUrl: result.playlistUrl, trackCount: result.trackCount, skipped: result.skipped })
  }
  // Let the user try again at once, except when Spotify asked us to back off.
  if (result.reason !== "busy") {
    const { error } = await supabase.from("users").update({ playlist_requested_at: null }).eq("id", userId)
    if (error) console.error(`[playlist/send] cooldown release failed err="${error.message}"`)
  }
  const [status, message] = FAILURES[result.reason]
  return apiError(message, status)
})
