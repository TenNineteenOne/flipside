import { withCronRoute } from "@/lib/api/with-authed-route"
import { searchPreviews } from "@/lib/music-provider/previews"
import { warmPreviews } from "@/lib/recommendation/preview-warm"

export const maxDuration = 300
/** No lookup starts after this, so the last one and the flush fit inside maxDuration. */
const BUDGET_MS = 270_000

export const GET = withCronRoute("cron/preview-warm", async ({ supabase }) => {
  const started = Date.now()
  try {
    const r = await warmPreviews(supabase, { search: (name) => searchPreviews(name, 5), deadline: started + BUDGET_MS })
    console.log(
      `[preview-warm] checked=${r.checked} positive=${r.positive} negative=${r.negative} failed=${r.failed} ms=${Date.now() - started}`,
    )
    return Response.json({ success: true, ...r })
  } catch (err) {
    console.error("[preview-warm] fail", err instanceof Error ? err.message : err)
    return Response.json({ error: "An unexpected error occurred" }, { status: 500 })
  }
})
