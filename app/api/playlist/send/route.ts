import { withAuthedCsrfRoute, type ServiceClient } from "@/lib/api/with-authed-route"
import { claimCooldown } from "@/lib/cooldown"
import { apiError } from "@/lib/errors"
import { assemblePlaylist, PLAYLIST_CARDS } from "@/lib/playlist/assemble"
import { isPlaylistConfigured } from "@/lib/spotify/owner"

export const maxDuration = 120

/** Every user shares one unpublished Spotify quota. Longer than any run, so it is also the per-user lock. */
const PLAYLIST_COOLDOWN_MS = 10 * 60_000

/** A build shows its first cards at once and adds the rest over the next seconds. */
const BUILD_MS = 20_000

/** Someone who clicks while the Feed is still filling gets the whole Feed, not its first three artists. */
async function waitForBuild(supabase: ServiceClient, userId: string): Promise<void> {
  const { data } = await supabase.from("users").select("last_generated_at").eq("id", userId).maybeSingle()
  if (!data?.last_generated_at) return
  const until = Date.parse(data.last_generated_at) + BUILD_MS
  while (Date.now() < until) {
    // Only this build's cards: a Regenerate's old queue is still there until its first ones land.
    const { count } = await supabase.from("recommendation_cache").select("id", { count: "exact", head: true })
      .eq("user_id", userId).is("seen_at", null).gte("created_at", data.last_generated_at)
    if ((count ?? 0) >= PLAYLIST_CARDS) return
    await new Promise((r) => setTimeout(r, 1500))
  }
}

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
  await waitForBuild(supabase, userId).catch(() => {}) // use the cards there are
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
