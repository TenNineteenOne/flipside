import { withAuthedCsrfRoute } from "@/lib/api/with-authed-route"
import { apiError, apiUnauthorized } from "@/lib/errors"
import { assemblePlaylist } from "@/lib/playlist/assemble"
import { claimTurn, RUN_MS } from "@/lib/playlist/lock"
import { DAILY_UPDATES, easternDay, updatesLeft, updatesUsed } from "@/lib/playlist/limit"
import { playlistUrl } from "@/lib/playlist/state"
import { FeedQueue, listChangedSince } from "@/lib/feed-queue"
import { isPlaylistConfigured } from "@/lib/spotify/owner"


export const maxDuration = 180 // lib/playlist/lock RUN_MS matches; up to 60 s behind another run, 40 s for the Feed, 45 s of searching
const FAILURES = {
  empty_feed: [409, "Your Feed is empty. Regenerate it first."],
  no_matches: [422, "None of these songs were found on Spotify. Try again with new artists."],
  grant: [503, "Spotify playlists are unavailable right now."],
  busy: [503, "Spotify is busy. Try again later."],
  failed: [502, "Couldn't update your playlist. Try again."],
} as const

export const POST = withAuthedCsrfRoute(async ({ userId, supabase }) => {
  if (!isPlaylistConfigured()) return apiError("Spotify playlists are not set up", 503)
  const turn = await claimTurn(supabase, userId)
  if (turn === "gone") return apiUnauthorized() // deleted on another device: the client signs out
  if (turn === "busy") return apiError("Your playlist can't update right now. Try again in a few minutes.", 429)
  let backOff = false
  try {
    const { data: user, error } = await supabase
      .from("users")
      .select("flipside_playlist_id, weekly_playlist_updated_at, playlist_artist_ids, playlist_day, playlist_day_count")
      .eq("id", userId)
      .maybeSingle()
    if (error || !user) throw new Error(`user read failed: ${error?.message ?? "no row"}`)
    const day = easternDay() // the day it was pressed, also when the run ends after midnight
    const used = updatesUsed(user, day)
    if (updatesLeft(used) === 0) {
      return Response.json({ error: `Your playlist has had its ${DAILY_UPDATES} updates for today. Try again tomorrow.`, updatesLeft: 0 }, { status: 429 })
    }

    // Someone who updates while the Feed is still filling gets the whole Feed, not its first three artists.
    const feed = await new FeedQueue(supabase, userId).loadWhole()
    // Nothing new (another tab or device did it): no Spotify calls.
    if (
      user.flipside_playlist_id && user.weekly_playlist_updated_at && feed.ids.length > 0 &&
      !listChangedSince(feed.ids, user.playlist_artist_ids)
    ) {
      return Response.json({ playlistUrl: playlistUrl(user.flipside_playlist_id), updatedAt: user.weekly_playlist_updated_at, artistIds: feed.ids, updatesLeft: updatesLeft(used) })
    }

    const result = await assemblePlaylist(supabase, userId, feed)
    if (!result.ok) {
      backOff = result.reason === "busy"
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
    // Spotify asked us to back off: keep the lock for the rest of LOCK_MS, dated so that nobody waits for it.
    const stamp = backOff ? new Date(Date.now() - RUN_MS - 1000).toISOString() : null
    const { error } = await supabase.from("users").update({ playlist_requested_at: stamp }).eq("id", userId)
    if (error) console.error(`[playlist/send] lock release failed err="${error.message}"`)
  }
})
