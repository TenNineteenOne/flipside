import { withCronRoute } from "@/lib/api/with-authed-route"
import { claimCooldown } from "@/lib/cooldown"
import { apiError } from "@/lib/errors"
import { latestWeekday, shareOf, WEDNESDAY } from "@/lib/playlist/state"
import { regenerateFeed } from "@/lib/recommendation/refresh-feed"

export const maxDuration = 300

/** No new user is started after this; one regeneration must fit in what is left of maxDuration. */
const START_BUDGET_MS = 150_000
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
  for (const user of due.slice(0, shareOf(due.length, new Date(started), WEDNESDAY, LAST_HOUR))) {
    if (Date.now() - started > START_BUDGET_MS) break
    const stamp = Date.now()
    if ((await claimCooldown(supabase, user.id, "last_generated_at", stamp - dayStart.getTime(), stamp)) === "cooling") continue
    try {
      const result = await regenerateFeed(supabase, user.id, user.fame_level)
      if (result === "fresh") refreshed++
      else failed++
      if (result === "down") {
        // Just before today: due again, but behind everyone not reached yet. Only our own stamp: the person may
        // have pressed Regenerate meanwhile.
        const { error: undoErr } = await supabase
          .from("users")
          .update({ last_generated_at: new Date(dayStart.getTime() - 1).toISOString() })
          .eq("id", user.id)
          .eq("last_generated_at", new Date(stamp).toISOString())
        if (undoErr) console.error(`[weekly-feed] retry not booked err="${undoErr.message}"`)
      }
    } catch (err) {
      failed++
      console.error(`[weekly-feed] failed err="${err instanceof Error ? err.message : err}"`)
    }
  }
  console.log(`[weekly-feed] due=${due.length} refreshed=${refreshed} failed=${failed}`)
  return Response.json({ success: true, due: due.length, refreshed, failed })
})
