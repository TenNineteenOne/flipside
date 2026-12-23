import { createServiceClient } from "@/lib/supabase/server"
import { apiError, dbError } from "@/lib/errors"
import { isValidArtistId } from "@/lib/spotify-ids"
import { withAuthedCsrfRoute } from "@/lib/api/with-authed-route"
import { isSignal } from "@/lib/signal"

/**
 * DELETE /api/feedback/[artistId][?signal=<what the device showed>]
 * Soft-deletes the live verdict (deleted_at), as rpc_delete_feedback_v2 did: seen_at, skip_at and the challenge stay.
 * With `signal`, one conditional update deletes it only while the stored verdict is that signal, so a device whose
 * screen is out of date (another device changed the verdict) can't delete the newer one, even one written a moment
 * before this. Without it (History's remove), whatever verdict is there goes. When nothing matched, `signal` answers
 * 409 with the verdict the server holds (`signal`, null for none) and changes nothing, so the client's Undo stops
 * there instead of going on to clear seen_at, and shows that verdict.
 */
export const DELETE = withAuthedCsrfRoute(
  async ({ userId, request }, { params }: { params: Promise<{ artistId: string }> }) => {
    const { artistId } = await params

    if (!isValidArtistId(artistId)) return apiError("Invalid artist ID", 400)
    const shown = new URL(request.url).searchParams.get("signal")
    if (shown !== null && !isSignal(shown)) return apiError("signal must be thumbs_up, thumbs_down, or skip", 400)

    const supabase = createServiceClient()
    let update = supabase
      .from("feedback")
      .update({ deleted_at: new Date().toISOString() })
      .eq("user_id", userId)
      .eq("artist_id", artistId)
      .is("deleted_at", null)
    if (shown !== null) update = update.eq("signal", shown)
    const { data: deleted, error } = await update.select("signal")
    if (error) return dbError(error, "feedback/delete")

    if (shown !== null && !deleted.length) {
      // What it holds now, for the screen: read after the refused write, so it can't undo anything.
      const { data, error: readError } = await supabase
        .from("feedback")
        .select("signal")
        .eq("user_id", userId)
        .eq("artist_id", artistId)
        .is("deleted_at", null)
        .maybeSingle()
      if (readError) return dbError(readError, "feedback/delete-read")
      return Response.json({ error: "The verdict has changed since this screen loaded", signal: data?.signal ?? null }, { status: 409 })
    }

    return new Response(null, { status: 204 })
  }
)
