import { createServiceClient } from "@/lib/supabase/server"
import { apiError, dbError } from "@/lib/errors"
import { isValidArtistId } from "@/lib/spotify-ids"
import { withAuthedJsonRoute } from "@/lib/api/with-authed-route"
import { ensureCurrentChallenge } from "@/lib/challenges/engine"
import { FeedQueue } from "@/lib/feed-queue"
import { isSignal } from "@/lib/signal"

export const POST = withAuthedJsonRoute(async ({ userId, body }) => {
  const { artistId, signal, clearDismiss } = body as { artistId?: string; signal?: string; clearDismiss?: boolean }
  if (!artistId || !isValidArtistId(artistId))
    return apiError("Valid artistId (uuid) is required", 400)
  if (!isSignal(signal))
    return apiError("signal must be thumbs_up, thumbs_down, or skip", 400)

  const supabase = createServiceClient()

  // The feedback RPC credits the weekly challenge but no-ops when this week's
  // row doesn't exist yet, so assign it first. Best-effort: never fails the feedback write.
  if (signal === "thumbs_up") {
    await ensureCurrentChallenge(supabase, userId).catch((err) => {
      console.error("[feedback] ensure-challenge failed", err instanceof Error ? err.message : err)
    })
  }

  const before = new Date().toISOString()
  const { error: rpcError } = await supabase.rpc("rpc_record_feedback_v2", {
    p_user_id: userId,
    p_artist_id: artistId,
    p_signal: signal,
  })

  if (rpcError) return dbError(rpcError, "feedback/rpc")

  // An Undo of a Dismiss over a rating: the rating stays (and seen_at with it), only the dismissed mark goes. After the
  // RPC, and only a mark older than this request, so a Dismiss from another device landing in between survives. A failure here leaves a rated, still-dismissed card, never one back in the Feed.
  if (clearDismiss === true && signal !== "skip") {
    const failed = await new FeedQueue(supabase, userId).clearDismissMark(artistId, before)
    if (failed) return dbError(failed, "feedback/clear-dismiss")
  }

  return Response.json({ success: true })
})
