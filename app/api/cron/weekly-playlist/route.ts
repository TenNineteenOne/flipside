import { withCronRoute, type ServiceClient } from "@/lib/api/with-authed-route"
import { claimCooldown } from "@/lib/cooldown"
import { apiError } from "@/lib/errors"
import { assemblePlaylist } from "@/lib/playlist/assemble"
import { MAX_SEARCH_MS } from "@/lib/playlist/match"
import { backoffStamp, freedStamp, LOCK_MS } from "@/lib/playlist/lock"
import { latestWeekday, shareOf, THURSDAY } from "@/lib/playlist/state"
import { withinBudget } from "@/lib/within-budget"
import { runClock } from "@/lib/run-clock"
import { buildFeed } from "@/lib/recommendation/refresh-feed"
import { FeedQueue, MIN_FRESH_CARDS } from "@/lib/feed-queue"
import { isPlaylistConfigured } from "@/lib/spotify/owner"

export const maxDuration = 300

/**
 * One user's path must fit in maxDuration (#349): blocking build, then the background tiers (stopped AFTER_TOPUP_MS before
 * the end), then loading the Feed and the lock restamp, then the playlist (search up to MAX_SEARCH_MS, a request already sent, the writes).
 */
const BLOCKING_MS = 90_000
const LOAD_MS = 5_000
const WRITES_MS = 30_000
/** The owner's token refresh (one request, 10 s at most) comes before the search. */
const TOKEN_MS = 10_000
const PLAYLIST_MS = TOKEN_MS + MAX_SEARCH_MS + WRITES_MS
/** Left of the run when the top-up's background tiers must be stopped (their abort comes STOP_GRACE_MS earlier). */
const AFTER_TOPUP_MS = PLAYLIST_MS + LOAD_MS
/** No new user is started with less than this left: a build that blocks for BLOCKING_MS and is then stopped still leaves the rest. */
const START_MS = AFTER_TOPUP_MS + BLOCKING_MS
/** The last of Thursday's hourly runs in vercel.json: 2 am Eastern in winter, 3 am in summer. */
const LAST_HOUR = 7

/** Someone whose Feed is short (a failed or cut-short build) gets a fresh batch first. */
async function topUpFeed(supabase: ServiceClient, userId: string, fameLevel: number, by: number): Promise<void> {
  if (!(await new FeedQueue(supabase, userId).load()).filling) return
  // A build that blocks longer than BLOCKING_MS is given up on: the Feed is used as it stands, and the build is stopped
  // (background aborted, confirms flushed) as soon as it returns, so it does not run on beside the next user's.
  const pending = buildFeed(supabase, { id: userId, fame_level: fameLevel }, "append")
  const build = await withinBudget(pending, BLOCKING_MS)
  if (!build) {
    // shortcut: tier 1 has no abort, so it runs on until it returns; an abort for it would go through the engine.
    void pending.then((late) => late.stop(), () => {})
    throw new Error(`top-up blocked for more than ${BLOCKING_MS / 1000} s`)
  }
  // No colour pass: it has no time limit of its own, and the nightly job paints what is left.
  await build.finish(by, { colours: false })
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
  const clock = runClock("api/cron/weekly-playlist", started)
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
    if (clock.past(START_MS)) break
    if ((await claimCooldown(supabase, user.id, "playlist_requested_at", LOCK_MS)) === "cooling") continue
    try {
      await topUpFeed(supabase, user.id, user.fame_level, clock.by(AFTER_TOPUP_MS))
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
    const { error: restampErr } = await supabase.from("users").update({ playlist_requested_at: new Date().toISOString() }).eq("id", user.id)
    if (restampErr) {
      // Without a fresh stamp an account delete could see the lock as stale while the playlist is built: leave this user for tomorrow.
      console.error(`[weekly-playlist] restamp failed err="${restampErr.message}"`)
      failed.restamp = (failed.restamp ?? 0) + 1
      await supabase.from("users").update({ playlist_requested_at: freedStamp() }).eq("id", user.id)
      continue
    }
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
