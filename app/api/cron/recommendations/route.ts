import { apiError } from "@/lib/errors"
import { expireAndPrune } from "@/lib/feed-queue/nightly"
import { withCronRoute } from "@/lib/api/with-authed-route"
import { backfillArtistPictures } from "@/lib/feed/artist-pictures"
import { refreshStaleHistories } from "@/lib/history/pull"

export const maxDuration = 300
/** No history pull starts after this, so the last one fits in what is left of maxDuration. */
const REFRESH_BUDGET_MS = 180_000
/** Likewise for artist pictures, which go last. */
const PICTURES_BUDGET_MS = 220_000

export const GET = withCronRoute("cron", async ({ supabase }) => {
  const now = new Date()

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
  const refreshed = await refreshStaleHistories(supabase, now.getTime() + REFRESH_BUDGET_MS)
  console.log(`[cron/recommendations] refreshed ${refreshed} listening histories`)

  // Step 5: pictures for artists stored without one (#167).
  await backfillArtistPictures(supabase, now.getTime() + PICTURES_BUDGET_MS)

  console.log(
    `[cron/recommendations] Expired ${counts.expired} stale entries; deleted ${counts.deleted} > 30d old`,
  )
  return Response.json({ success: true, ...counts })
})
