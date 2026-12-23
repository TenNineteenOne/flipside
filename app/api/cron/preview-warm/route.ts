import { withCronRoute } from "@/lib/api/with-authed-route"
import { searchPreviews } from "@/lib/music-provider/previews"
import { warmPreviews } from "@/lib/recommendation/preview-warm"
import { runClock } from "@/lib/run-clock"

export const maxDuration = 300
/**
 * No lookup starts with less than this left. Worst case one artist is 2 iTunes + 2 Deezer calls at
 * an 8 s timeout each (32 s), plus the flush.
 */
const AFTER_LOOKUPS_MS = 100_000

export const GET = withCronRoute("cron/preview-warm", async ({ supabase }) => {
  const started = Date.now()
  try {
    const r = await warmPreviews(supabase, { search: (name) => searchPreviews(name, 5), deadline: runClock("api/cron/preview-warm", started).by(AFTER_LOOKUPS_MS) })
    console.log(
      `[preview-warm] checked=${r.checked} positive=${r.positive} negative=${r.negative} failed=${r.failed} ms=${Date.now() - started}`,
    )
    return Response.json({ success: true, ...r })
  } catch (err) {
    console.error("[preview-warm] fail", err instanceof Error ? err.message : err)
    return Response.json({ error: "An unexpected error occurred" }, { status: 500 })
  }
})
