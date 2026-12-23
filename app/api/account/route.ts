import { signOut } from "@/lib/auth"
import { signedOutCookie } from "@/lib/auth-sign-out"
import { createServiceClient } from "@/lib/supabase/server"
import { apiError } from "@/lib/errors"
import { clearPlaylist } from "@/lib/playlist/assemble"
import { claimTurn, type PlaylistTurn } from "@/lib/playlist/lock"
import { isPlaylistConfigured } from "@/lib/spotify/owner"
import { withAuthedCsrfRoute } from "@/lib/api/with-authed-route"
import { runClock } from "@/lib/run-clock"
import { withinBudget } from "@/lib/within-budget"

export const maxDuration = 120 // lib/run-clock checks it. Up to 62 s behind a running playlist update, then CLEAR_MS for the clear
/** The clear is best effort: it never delays the delete past this. */
const CLEAR_MS = 20_000
/** Left of the run for the delete and the sign-out: the clear is cut short to leave it, however long the wait was. */
const DELETE_MS = 10_000

export const DELETE = withAuthedCsrfRoute(async ({ userId, request }): Promise<Response> => {
  // shortcut: starts after withAuthedCsrfRoute's auth round trip, so DELETE_MS also covers that; start it in the wrapper if auth gets slow.
  const clock = runClock("api/account")
  const supabase = createServiceClient()

  // Wait for a running playlist update, so its songs can't land after the clear. One that outlives the wait is not
  // stopped: shortcut: a run over 60 s can still refill the playlist, when updates can end sooner than a minute and a half.
  let turn: PlaylistTurn | undefined
  const configured = isPlaylistConfigured()
  if (configured) {
    const claimed = await claimTurn(supabase, userId, { wait: true })
    if (typeof claimed !== "string") turn = claimed
    // needs the row we are about to delete; Spotify retries and waits can run long, and the account must go
    await withinBudget(clearPlaylist(supabase, userId), Math.max(0, Math.min(CLEAR_MS, clock.by(DELETE_MS) - Date.now())))
  }

  // All child tables that reference users(id) have ON DELETE CASCADE, so deleting
  // the user row cascades to all data. (The only historical non-cascade FKs were
  // groups.created_by / group_activity.user_id, and those tables were removed in
  // migration 0010_remove_social_features — nothing left to block the delete.)
  const { error } = await supabase.from("users").delete().eq("id", userId)
  if (error) {
    console.error("[account/delete] failed:", error.message)
    // They stay and can update. The playlist was just emptied, so it no longer matches the Feed it was made from.
    if (configured) await supabase.from("users").update({ playlist_artist_ids: null }).eq("id", userId)
    await turn?.release("done")
    return apiError("Failed to delete account", 500)
  }

  console.log(`[account/delete] deleted userId=${userId}`)

  // No redirect: fetch would replay the DELETE against "/" (405). The client navigates; this only clears the cookie.
  await signOut({ redirect: false })
  return Response.json({ success: true }, { headers: { "set-cookie": signedOutCookie(request.url) } })
})
