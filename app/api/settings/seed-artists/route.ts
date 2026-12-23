import { apiError, dbError } from "@/lib/errors"
import { createServiceClient } from "@/lib/supabase/server"
import { isValidArtistId } from "@/lib/spotify-ids"
import { validateSeedArtists } from "@/lib/seed-artist-validation"
import { withAuthedRoute, withAuthedCsrfRoute } from "@/lib/api/with-authed-route"
import { MAX_SEED_ARTISTS, SeedPicks } from "@/lib/seed-picks"

export const GET = withAuthedRoute(async ({ userId }) => {
  const { data, error } = await new SeedPicks(createServiceClient(), userId).list()
  if (error) return dbError(error, "settings/seed-artists/list")
  return Response.json({ artists: data })
})

// POST keeps body-parsing local (not withAuthedJsonRoute) so the invalid-body
// error message stays "Invalid JSON body", matching this route's prior
// behavior exactly — the wrapper's built-in body parser says "Invalid JSON".
export const POST = withAuthedCsrfRoute(async ({ userId, request }) => {
  let body: { artists?: unknown } | null
  try {
    body = await request.json()
  } catch {
    return apiError("Invalid JSON body", 400)
  }

  const result = validateSeedArtists(body?.artists, { min: 1, max: MAX_SEED_ARTISTS })
  if (!result.ok) return apiError(result.error, 400)

  const failed = await new SeedPicks(createServiceClient(), userId).add(result.artists, "settings/seed-artists")
  return failed ?? Response.json({ success: true })
})

export const DELETE = withAuthedCsrfRoute(async ({ userId, request }) => {
  const id = new URL(request.url).searchParams.get("id")
  if (!id || !isValidArtistId(id)) {
    return apiError("Valid artist id (uuid) required", 400)
  }

  const { error } = await new SeedPicks(createServiceClient(), userId).remove(id)
  if (error) return dbError(error, "settings/seed-artists/delete")

  return Response.json({ success: true })
})
