import { withCronRoute } from "@/lib/api/with-authed-route"
import { FeedQueue } from "@/lib/feed-queue"
import { apiError } from "@/lib/errors"
import { latestWeekday, shareOf, WEDNESDAY } from "@/lib/playlist/state"
import { regenerateFeed } from "@/lib/recommendation/refresh-feed"
import { runClock } from "@/lib/run-clock"

export const maxDuration = 300

/**
 * Left of the run when a user's build must be stopped: a blocking part still running is given up on, the background's
 * abort comes STOP_GRACE_MS earlier. This is for the replacement, one batch of colours (13 s) and the stamp.
 */
const AFTER_BUILD_MS = 30_000
/** No new user is started with less than this left: a build gets at least 120 s before it is stopped. */
const START_MS = AFTER_BUILD_MS + 120_000
/** The last of Wednesday's hourly runs in vercel.json. */
const LAST_HOUR = 23

/**
 * Regenerate every user's Feed on Wednesday, a few users an hour so Last.fm and iTunes
 * never see a burst. Anyone whose Feed already generated that day is done: their cards are
 * fresh, and it may be open in front of them. `last_generated_at` is stamped before the
 * work, so nobody gets two Feeds in a week. If a music service was down the stamp is taken back, and a later
 * run that day tries again (#285); a build that merely found few artists is done for the week.
 */
export const GET = withCronRoute("weekly-feed", async ({ supabase }) => {
  const started = Date.now()
  const clock = runClock("api/cron/weekly-feed", started)
  const dayStart = latestWeekday(new Date(started), WEDNESDAY)
  const { data, error } = await supabase
    .from("users")
    .select("id, fame_level, onboarding_completed_at, lastfm_username")
    .or(`last_generated_at.is.null,last_generated_at.lt."${dayStart.toISOString()}"`)
    .order("last_generated_at", { ascending: true, nullsFirst: true })
  if (error) {
    console.error(`[weekly-feed] queue read failed err="${error.message}"`)
    return apiError("An unexpected error occurred", 500)
  }
  // Someone still in onboarding has given us nothing to go on (same rule as /feed's resume check).
  const due = (data ?? []).filter((u) => u.onboarding_completed_at || u.lastfm_username)

  let refreshed = 0
  let failed = 0
  let reached = 0
  const share = due.slice(0, shareOf(due.length, new Date(started), WEDNESDAY, LAST_HOUR))
  for (const user of share) {
    if (clock.past(START_MS)) break
    reached++
    const stamp = Date.now()
    const claim = await new FeedQueue(supabase, user.id).claimBuild(stamp - dayStart.getTime(), stamp)
    if (!claim) continue
    try {
      const result = await regenerateFeed(supabase, user.id, user.fame_level, clock.by(AFTER_BUILD_MS))
      if (result === "fresh") refreshed++
      else failed++
      if (result === "down") {
        // Just before today: due again, but behind everyone not reached yet. Only our own stamp: the person may
        // have pressed Regenerate meanwhile.
        await claim.release(new Date(dayStart.getTime() - 1))
      }
    } catch (err) {
      failed++
      console.error(`[weekly-feed] failed err="${err instanceof Error ? err.message : err}"`)
      // Like an outage: a throw after the build began (the replacement, the colours) must not cost the person their week.
      await claim.release(new Date(dayStart.getTime() - 1)).catch(() => {})
    }
  }
  // Users of this run's share that the time ran out for: still due, so a later hourly run takes them.
  const deferred = share.length - reached
  console.log(`[weekly-feed] due=${due.length} refreshed=${refreshed} failed=${failed} deferred=${deferred}`)
  return Response.json({ success: true, due: due.length, refreshed, failed })
})
