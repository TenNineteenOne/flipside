import { dbError } from "@/lib/errors"
import { withAuthedRoute } from "@/lib/api/with-authed-route"
import { FeedQueue } from "@/lib/feed-queue"

export const GET = withAuthedRoute(async ({ userId, supabase }): Promise<Response> => {
  let feed
  try {
    // The same list, in the same order, as the feed page's first paint.
    feed = await new FeedQueue(supabase, userId).load()
  } catch (err) {
    return dbError(err as { message: string }, "recommendations/fetch")
  }

  // X-Feed-Built-At (Feed.builtAt): a Regenerate whose answer was lost compares it with the press, on this clock
  // (X-Server-Now), to tell the new Feed from the old one (lib/client/regenerate.ts). Absent with no unrated card.
  // Headers, not body fields: the feed-queue checks record the bodies.
  // Return empty — client will trigger POST /api/recommendations/generate via useEffect
  const headers: Record<string, string> = { "X-Server-Now": new Date().toISOString() }
  if (feed.builtAt) headers["X-Feed-Built-At"] = feed.builtAt
  return Response.json({ recommendations: feed.unrated, generating: false }, { headers })
})
