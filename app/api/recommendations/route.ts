import { dbError } from "@/lib/errors"
import { withAuthedRoute } from "@/lib/api/with-authed-route"
import { FeedQueue } from "@/lib/feed-queue"

export const GET = withAuthedRoute(async ({ userId, supabase }): Promise<Response> => {
  let recommendations
  try {
    // The same list, in the same order, as the feed page's first paint.
    recommendations = (await new FeedQueue(supabase, userId).load()).unrated
  } catch (err) {
    return dbError(err as { message: string }, "recommendations/fetch")
  }

  // Return empty — client will trigger POST /api/recommendations/generate via useEffect
  return Response.json({ recommendations, generating: false })
})
