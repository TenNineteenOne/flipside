import { withAuthedCsrfRoute, type ServiceClient } from "@/lib/api/with-authed-route"
import { claimCooldown } from "@/lib/cooldown"
import { apiError } from "@/lib/errors"
import { assemblePlaylist } from "@/lib/playlist/assemble"
import { DAILY_UPDATES, easternDay, updatesLeft, updatesUsed } from "@/lib/playlist/limit"
import { feedHasNew, playlistUrl } from "@/lib/playlist/state"
import { loadFeed, type Feed } from "@/lib/recommendation/feed-list"
import { isPlaylistConfigured } from "@/lib/spotify/owner"

export const maxDuration = 120

/** One update at a time per user: released when it ends, and longer than any run in case it never does. */
const LOCK_MS = 10 * 60_000

/** A build shows its first cards at once and adds the rest in the background; measured at 18 s on the live site. */
const BUILD_MS = 40_000

/** Someone who updates while the Feed is still filling gets the whole Feed, not its first three artists. */
async function loadWholeFeed(supabase: ServiceClient, userId: string, generatedAt: string | null): Promise<Feed> {
  const until = generatedAt ? Date.parse(generatedAt) + BUILD_MS : 0
  for (;;) {
    const feed = await loadFeed(supabase, userId, { keep: true })
    if (!feed.filling || Date.now() >= until) return feed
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
  if ((await claimCooldown(supabase, userId, "playlist_requested_at", LOCK_MS)) === "cooling") {
    return apiError("Your playlist can't update right now. Try again in a few minutes.", 429)
  }
  let keepLock = false
  try {
    const { data: user, error } = await supabase
      .from("users")
      .select("last_generated_at, flipside_playlist_id, weekly_playlist_updated_at, playlist_artist_ids, playlist_day, playlist_day_count")
      .eq("id", userId)
      .maybeSingle()
    if (error || !user) throw new Error(`user read failed: ${error?.message ?? "no row"}`)
    const day = easternDay() // the day it was pressed, also when the run ends after midnight
    const used = updatesUsed(user, day)
    if (updatesLeft(used) === 0) {
      return Response.json({ error: `Your playlist has had its ${DAILY_UPDATES} updates for today. Try again tomorrow.`, updatesLeft: 0 }, { status: 429 })
    }

    const feed = await loadWholeFeed(supabase, userId, user.last_generated_at)
    // Nothing new (another tab or device did it): no Spotify calls.
    if (
      user.flipside_playlist_id && user.weekly_playlist_updated_at && feed.ids.length > 0 &&
      !feedHasNew({ feed_artist_ids: feed.ids, playlist_artist_ids: user.playlist_artist_ids })
    ) {
      return Response.json({ playlistUrl: playlistUrl(user.flipside_playlist_id), updatedAt: user.weekly_playlist_updated_at, artistIds: feed.ids, updatesLeft: updatesLeft(used) })
    }

    const result = await assemblePlaylist(supabase, userId, feed)
    if (!result.ok) {
      keepLock = result.reason === "busy" // Spotify asked us to back off
      const [status, message] = FAILURES[result.reason]
      return apiError(message, status)
    }
    const { error: countErr } = await supabase.from("users").update({ playlist_day: day, playlist_day_count: used + 1 }).eq("id", userId)
    if (countErr) console.error(`[playlist/send] count write failed err="${countErr.message}"`)
    return Response.json({
      playlistUrl: result.playlistUrl, updatedAt: new Date().toISOString(), trackCount: result.trackCount,
      missingArtists: result.missingArtists, artistIds: result.artistIds, updatesLeft: updatesLeft(used + 1),
    })
  } catch (err) {
    console.error(`[playlist/send] failed err="${err instanceof Error ? err.message : err}"`)
    return apiError(FAILURES.failed[1], FAILURES.failed[0])
  } finally {
    if (!keepLock) {
      const { error } = await supabase.from("users").update({ playlist_requested_at: null }).eq("id", userId)
      if (error) console.error(`[playlist/send] lock release failed err="${error.message}"`)
    }
  }
})
