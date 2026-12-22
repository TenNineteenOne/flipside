import { apiError } from "@/lib/errors"
import { createServiceClient } from "@/lib/supabase/server"
import { validateSeedArtists } from "@/lib/seed-artist-validation"
import { withAuthedCsrfRoute } from "@/lib/api/with-authed-route"
import { MAX_SEED_ARTISTS, SeedPicks } from "@/lib/seed-picks"

// withAuthedCsrfRoute (not withAuthedJsonRoute): the invalid-body error here
// is "Invalid JSON body", matching /api/settings/seed-artists — not the
// wrapper's generic "Invalid JSON" — so body-parsing stays local.
export const POST = withAuthedCsrfRoute(async ({ userId, request }) => {
  let body: { artists?: unknown } | null
  try {
    body = await request.json()
  } catch {
    return apiError("Invalid JSON body", 400)
  }

  // `body?.`: a JSON `null` body parses fine and must 400, not throw.
  const result = validateSeedArtists(body?.artists, { min: 3, max: MAX_SEED_ARTISTS })
  if (!result.ok) return apiError(result.error, 400)

  const failed = await new SeedPicks(createServiceClient(), userId).add(result.artists, "onboarding/seeds")
  return failed ?? Response.json({ success: true })
})
