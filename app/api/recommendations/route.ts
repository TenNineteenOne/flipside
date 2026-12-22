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

  // X-Feed-Built-At: when the oldest unrated card on the list was written (a build stamps every row it writes, re-picked
  // waiting rows included); absent with none or when it can't be read. A Regenerate whose answer was lost compares it with
  // the press, on this clock (X-Server-Now), to tell the new Feed from the old one (lib/client/regenerate.ts).
  // Headers, not body fields: the feed-queue checks record the bodies.
  const ids = recommendations.map((c) => c.id)
  // shortcut: reads the queue table outside FeedQueue (lib/feed-queue was being changed by another branch); move this
  // read into FeedQueue.load (a `builtAt` on Feed) once that branch has landed.
  const { data: stamps } = ids.length
    // eslint-disable-next-line no-restricted-syntax -- a read-only stamp, see the shortcut above
    ? await supabase.from("recommendation_cache").select("created_at").eq("user_id", userId).in("artist_id", ids)
    : { data: [] }
  const times = (stamps ?? []).map((r) => Date.parse(r.created_at as string))
  const builtAt = times.length === ids.length && ids.length ? new Date(Math.min(...times)).toISOString() : null

  // Return empty — client will trigger POST /api/recommendations/generate via useEffect
  const headers: Record<string, string> = { "X-Server-Now": new Date().toISOString() }
  if (builtAt) headers["X-Feed-Built-At"] = builtAt
  return Response.json({ recommendations, generating: false }, { headers })
})
