import { apiError } from "@/lib/errors"
import { expireAndPrune } from "@/lib/feed-queue/nightly"
import { withCronRoute } from "@/lib/api/with-authed-route"
import { backfillArtistPictures } from "@/lib/feed/artist-pictures"
import { refreshStaleHistories } from "@/lib/history/pull"
import { pruneStaleCache } from "@/lib/lastfm/cache"
import { runClock } from "@/lib/run-clock"

export const maxDuration = 300
/** No history pull starts with less than this left, so the last one fits. */
const AFTER_REFRESH_MS = 120_000
/** Likewise for artist pictures. */
const AFTER_PICTURES_MS = 80_000
/** And for the cache prune's batches, after them. */
const AFTER_PRUNE_MS = 30_000

export const GET = withCronRoute("cron", async ({ supabase }) => {
  const now = new Date()
  const clock = runClock("api/cron/recommendations", now.getTime())

  // Steps 1 and 2: old unseen entries leave the queue, and rows expired for more than 30 days go (a failed delete is
  // only logged there: the expiry already succeeded).
  let counts
  try {
    counts = await expireAndPrune(supabase, now)
  } catch (err) {
    console.error("[cron/recommendations] Expire error:", (err as { message: string }).message)
    return apiError("An unexpected error occurred", 500)
  }

  // Step 3: drop login rate-limit rows (hashed visitor IPs) a day past their
  // 1-minute window; nothing reads them after that.
  const { error: attemptsErr } = await supabase
    .from("login_attempts")
    .delete()
    .lt("window_start", new Date(now.getTime() - 86_400_000).toISOString())

  if (attemptsErr) {
    console.error("[cron/recommendations] login_attempts delete error:", attemptsErr.message)
    // Don't fail the whole job — the cache cleanup already ran.
  }

  // Step 4: weekly refresh of connected listening histories (#242).
  const refreshed = await refreshStaleHistories(supabase, clock.by(AFTER_REFRESH_MS))
  console.log(`[cron/recommendations] refreshed ${refreshed} listening histories`)

  // Step 5: pictures for artists stored without one (#167).
  await backfillArtistPictures(supabase, clock.by(AFTER_PICTURES_MS))

  // Step 6: Last.fm cache rows long past use (#360). Last, so it can't take time from the steps above. Never fails the job.
  await pruneStaleCache(supabase, clock.by(AFTER_PRUNE_MS))

  console.log(
    `[cron/recommendations] Expired ${counts.expired} stale entries; deleted ${counts.deleted} > 30d old`,
  )
  return Response.json({ success: true, ...counts })
})
