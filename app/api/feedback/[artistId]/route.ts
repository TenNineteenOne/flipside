import { createServiceClient } from "@/lib/supabase/server"
import { apiError, dbError } from "@/lib/errors"
import { isValidArtistId } from "@/lib/spotify-ids"
import { withAuthedCsrfRoute } from "@/lib/api/with-authed-route"
import { isSignal } from "@/lib/signal"

/**
 * DELETE /api/feedback/[artistId][?signal=<what the device showed>]
 * With `signal`, the verdict goes only while the stored one is that signal: a device whose screen
 * is out of date (another device changed the verdict) must not delete the newer one. Without it
 * (History's remove), whatever verdict is there goes. A mismatch answers 409 with the verdict the server holds
 * (`signal`, null for none) and changes nothing, so the client's Undo stops there instead of going on to clear
 * seen_at, and shows that verdict.
 */
// shortcut: check-then-act (the read, then the unconditional RPC): a verdict changed between the two is still deleted; closing it needs a conditional RPC, i.e. a migration.
export const DELETE = withAuthedCsrfRoute(
  async ({ userId, request }, { params }: { params: Promise<{ artistId: string }> }) => {
    const { artistId } = await params

    if (!isValidArtistId(artistId)) return apiError("Invalid artist ID", 400)
    const shown = new URL(request.url).searchParams.get("signal")
    if (shown !== null && !isSignal(shown)) return apiError("signal must be thumbs_up, thumbs_down, or skip", 400)

    const supabase = createServiceClient()

    if (shown !== null) {
      const { data, error } = await supabase
        .from("feedback")
        .select("signal")
        .eq("user_id", userId)
        .eq("artist_id", artistId)
        .is("deleted_at", null)
        .maybeSingle()
      if (error) return dbError(error, "feedback/delete-read")
      if (data?.signal !== shown)
        return Response.json({ error: "The verdict has changed since this screen loaded", signal: data?.signal ?? null }, { status: 409 })
    }

    const { error: rpcError } = await supabase.rpc("rpc_delete_feedback_v2", {
      p_user_id: userId,
      p_artist_id: artistId,
    })

    if (rpcError) return dbError(rpcError, "feedback/delete-rpc")

    return new Response(null, { status: 204 })
  }
)
