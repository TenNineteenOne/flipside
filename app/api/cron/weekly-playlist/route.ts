import { withCronRoute, type ServiceClient } from "@/lib/api/with-authed-route"
import { claimCooldown } from "@/lib/cooldown"
import { apiError } from "@/lib/errors"
import { assemblePlaylist } from "@/lib/playlist/assemble"
import { MAX_SEARCH_MS } from "@/lib/playlist/match"
import { backoffStamp, freedStamp, LOCK_MS } from "@/lib/playlist/lock"
import { latestWeekday, shareOf, THURSDAY } from "@/lib/playlist/state"
import { buildFeed } from "@/lib/recommendation/refresh-feed"
import { FeedQueue, MIN_FRESH_CARDS } from "@/lib/feed-queue"
import { isPlaylistConfigured } from "@/lib/spotify/owner"

export const maxDuration = 300

/** No new user is started after this; one user's generation plus songs must fit in what is left of maxDuration. */
const START_BUDGET_MS = 150_000
/** The Spotify writes after the search (token, create, put, stamp). */
const WRITES_MS = 30_000
/** A user's Feed top-up is stopped by here (counted from the run's start; its abort comes 10 s earlier), leaving the playlist its search (up to MAX_SEARCH_MS) and its writes inside maxDuration (#349). */
const FINISH_BY_MS = 300_000 - MAX_SEARCH_MS - WRITES_MS
/** The last of Thursday's hourly runs in vercel.json: 2 am Eastern in winter, 3 am in summer. */
const LAST_HOUR = 7

/** Someone whose Feed is short (a failed or cut-short build) gets a fresh batch first. */
async function topUpFeed(supabase: ServiceClient, userId: string, fameLevel: number, by: number): Promise<void> {
  if (!(await new FeedQueue(supabase, userId).load()).filling) return
  await (await buildFeed(supabase, { id: userId, fame_level: fameLevel }, "append")).finish(by)
}

/**
 * Refresh the playlist of everyone who opted in, has had no update since the latest
 * Thursday, and whose Feed has changed since their last one. Someone already up to date is done
 * for the week: what they do with their Feed after that is theirs to send. Thursday's runs
 * (vercel.json) share the users out between midnight and 4 am Eastern; one run on every other night picks up leftovers and new opt-ins.
 * Least recently tried first: a user who keeps failing can't block the rest.
 */
export const GET = withCronRoute("weekly-playlist", async ({ supabase }) => {
  if (!isPlaylistConfigured()) return Response.json({ success: true, skipped: "not configured" })
  const started = Date.now()
  const thursday = latestWeekday(new Date(started), THURSDAY).toISOString()
  const { data, error } = await supabase
    .from("users")
    .select("id, fame_level, flipside_playlist_id, playlist_artist_ids")
    .eq("weekly_playlist_opt_in", true)
    .or(`weekly_playlist_updated_at.is.null,weekly_playlist_updated_at.lt."${thursday}"`)
    .or(`weekly_playlist_checked_at.is.null,weekly_playlist_checked_at.lt."${thursday}"`)
    .order("playlist_requested_at", { ascending: true, nullsFirst: true })
    .limit(500)
  if (error) {
    console.error(`[weekly-playlist] queue read failed err="${error.message}"`)
    return apiError("An unexpected error occurred", 500)
  }
  const made = (data ?? []).filter((u) => u.flipside_playlist_id)
  let changed: Set<string>
  try {
    changed = await FeedQueue.changedSince(supabase, made.map((u) => ({ id: u.id, since: u.playlist_artist_ids })))
  } catch (err) {
    console.error(`[weekly-playlist] queue read failed err="${err instanceof Error ? err.message : err}"`)
    return apiError("An unexpected error occurred", 500)
  }
  const isDue = (u: NonNullable<typeof data>[number]) => !u.flipside_playlist_id || changed.has(u.id)
  const due = (data ?? []).filter(isDue)
  const current = (data ?? []).filter((u) => !isDue(u)).map((u) => u.id)
  for (let i = 0; i < current.length; i += 100) { // the ids go in the URL
    const { error: checkErr } = await supabase.from("users").update({ weekly_playlist_checked_at: new Date(started).toISOString() }).in("id", current.slice(i, i + 100))
    if (checkErr) console.error(`[weekly-playlist] check write failed err="${checkErr.message}"`)
  }

  let updated = 0
  const failed: Record<string, number> = {}
  const share = shareOf(due.length, new Date(started), THURSDAY, LAST_HOUR)
  for (const user of due.slice(0, share)) {
    if (Date.now() - started > START_BUDGET_MS) break
    if ((await claimCooldown(supabase, user.id, "playlist_requested_at", LOCK_MS)) === "cooling") continue
    try {
      await topUpFeed(supabase, user.id, user.fame_level, started + FINISH_BY_MS)
    } catch (err) {
      console.error(`[weekly-playlist] top-up failed err="${err instanceof Error ? err.message : err}"`) // use the cards there are
    }
    // A nearly empty Feed (an outage) must not gut a good playlist: leave it, tomorrow's run tries again.
    const feed = await new FeedQueue(supabase, user.id).load().catch(() => null)
    if (!feed || (user.flipside_playlist_id && feed.cards.length < MIN_FRESH_CARDS)) {
      failed.thin_feed = (failed.thin_feed ?? 0) + 1
      await supabase.from("users").update({ playlist_requested_at: freedStamp() }).eq("id", user.id)
      continue
    }
    // The top-up may have run long: the lock must be younger than lib/playlist/lock RUN_MS for the whole playlist step, or a
    // deleted account would see it as stale (#349).
    await supabase.from("users").update({ playlist_requested_at: new Date().toISOString() }).eq("id", user.id)
    const result = await assemblePlaylist(supabase, user.id, feed)
    if (result.ok) {
      updated++
      // Only after success: the stamp is what puts a failing user last in the queue.
      await supabase.from("users").update({ playlist_requested_at: null }).eq("id", user.id)
    } else {
      failed[result.reason] = (failed[result.reason] ?? 0) + 1
      if (result.reason === "grant" || result.reason === "busy") {
        // The same for everyone. The lock stays for 10 minutes (the button must not hammer Spotify), dated so nobody waits for it.
        await supabase.from("users").update({ playlist_requested_at: backoffStamp() }).eq("id", user.id)
        break
      }
      // The button works again at once; the old stamp still sorts this user behind those never tried.
      await supabase.from("users").update({ playlist_requested_at: freedStamp() }).eq("id", user.id)
    }
  }
  console.log(`[weekly-playlist] due=${due.length} updated=${updated} failed=${JSON.stringify(failed)}`)
  return failed.grant
    ? apiError("Spotify grant expired or missing: run scripts/connect-spotify-owner.ts", 500)
    : Response.json({ success: true, due: due.length, updated, failed })
})
