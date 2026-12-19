import { withCronRoute, type ServiceClient } from "@/lib/api/with-authed-route"
import { claimCooldown } from "@/lib/cooldown"
import { apiError } from "@/lib/errors"
import { assemblePlaylist, PLAYLIST_CARDS } from "@/lib/playlist/assemble"
import { latestWeekday, shareOf, THURSDAY } from "@/lib/playlist/state"
import { buildRecommendations } from "@/lib/recommendation/engine"
import { getUnseenRecommendations } from "@/lib/recommendation/feed-query"
import { MIN_FRESH_CARDS } from "@/lib/recommendation/refresh-feed"
import { FEED_PLAY_THRESHOLD } from "@/lib/recommendation/types"
import { fameToEngine } from "@/lib/settings/fame"
import { isPlaylistConfigured } from "@/lib/spotify/owner"

export const maxDuration = 300

/** No new user is started after this; one user's generation plus songs must fit in what is left of maxDuration. */
const START_BUDGET_MS = 150_000
const CLAIM_MS = 10 * 60_000
/** The last of Thursday's hourly runs in vercel.json: 2 am Eastern in winter, 3 am in summer. */
const LAST_HOUR = 7

const cardCount = async (supabase: ServiceClient, userId: string) =>
  (await getUnseenRecommendations(supabase, userId, { limit: PLAYLIST_CARDS })).length

/** Unseen cards expire after 3 days, so someone who hasn't visited needs a fresh batch first. */
async function topUpFeed(supabase: ServiceClient, userId: string, fameLevel: number): Promise<void> {
  if ((await cardCount(supabase, userId)) >= PLAYLIST_CARDS) return
  const { popularityCurve, undergroundMode } = fameToEngine(fameLevel)
  const { finish } = await buildRecommendations({ userId, playThreshold: FEED_PLAY_THRESHOLD, popularityCurve, undergroundMode })
  await finish()
}

/**
 * Refresh the playlist of everyone who opted in and has had no update since the
 * latest Thursday. Thursday's runs (vercel.json) share the users out between midnight
 * and 4 am Eastern; one run on every other night picks up leftovers and new opt-ins.
 * Least recently tried first: a user who keeps failing can't block the rest.
 */
export const GET = withCronRoute("weekly-playlist", async ({ supabase }) => {
  if (!isPlaylistConfigured()) return Response.json({ success: true, skipped: "not configured" })
  const started = Date.now()
  const { data: due, error } = await supabase
    .from("users")
    .select("id, fame_level, flipside_playlist_id")
    .eq("weekly_playlist_opt_in", true)
    .or(`weekly_playlist_updated_at.is.null,weekly_playlist_updated_at.lt."${latestWeekday(new Date(started), THURSDAY).toISOString()}"`)
    .order("playlist_requested_at", { ascending: true, nullsFirst: true })
    .limit(100)
  if (error) {
    console.error(`[weekly-playlist] queue read failed err="${error.message}"`)
    return apiError("An unexpected error occurred", 500)
  }

  let updated = 0
  const failed: Record<string, number> = {}
  const share = shareOf(due?.length ?? 0, new Date(started), THURSDAY, LAST_HOUR)
  for (const user of (due ?? []).slice(0, share)) {
    if (Date.now() - started > START_BUDGET_MS) break
    if ((await claimCooldown(supabase, user.id, "playlist_requested_at", CLAIM_MS)) === "cooling") continue
    try {
      await topUpFeed(supabase, user.id, user.fame_level)
    } catch (err) {
      console.error(`[weekly-playlist] top-up failed err="${err instanceof Error ? err.message : err}"`) // use the cards there are
    }
    // A nearly empty Feed (an outage) must not gut a good playlist: leave it, tomorrow's run tries again.
    if (user.flipside_playlist_id && (await cardCount(supabase, user.id)) < MIN_FRESH_CARDS) {
      failed.thin_feed = (failed.thin_feed ?? 0) + 1
      continue
    }
    const result = await assemblePlaylist(supabase, user.id)
    if (result.ok) updated++
    else {
      failed[result.reason] = (failed[result.reason] ?? 0) + 1
      if (result.reason === "grant" || result.reason === "busy") break // the same for everyone
    }
  }
  console.log(`[weekly-playlist] due=${due?.length ?? 0} updated=${updated} failed=${JSON.stringify(failed)}`)
  return failed.grant
    ? apiError("Spotify grant expired or missing: run scripts/connect-spotify-owner.ts", 500)
    : Response.json({ success: true, due: due?.length ?? 0, updated, failed })
})
