import { signOut } from "@/lib/auth"
import { signedOutCookie } from "@/lib/auth-sign-out"
import { createServiceClient } from "@/lib/supabase/server"
import { apiError } from "@/lib/errors"
import { clearPlaylist } from "@/lib/playlist/assemble"
import { claimTurn } from "@/lib/playlist/lock"
import { isPlaylistConfigured } from "@/lib/spotify/owner"
import { withAuthedCsrfRoute } from "@/lib/api/with-authed-route"

export const maxDuration = 120 // up to 62 s behind a running playlist update, then CLEAR_MS for the clear
/** The clear is best effort: it never delays the delete past this. */
const CLEAR_MS = 20_000

export const DELETE = withAuthedCsrfRoute(async ({ userId, request }): Promise<Response> => {
  const supabase = createServiceClient()

  // Wait for a running playlist update, so its songs can't land after the clear. One that outlives the wait is not
  // stopped: shortcut: a run over 60 s can still refill the playlist, when updates can end sooner than a minute and a half.
  let locked = false
  const configured = isPlaylistConfigured()
  if (configured) {
    locked = (await claimTurn(supabase, userId)) === "claimed"
    // needs the row we are about to delete; Spotify retries and waits can run long, and the account must go
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([clearPlaylist(supabase, userId), new Promise((r) => (timer = setTimeout(r, CLEAR_MS)))])
    clearTimeout(timer)
  }

  // All child tables that reference users(id) have ON DELETE CASCADE, so deleting
  // the user row cascades to all data. (The only historical non-cascade FKs were
  // groups.created_by / group_activity.user_id, and those tables were removed in
  // migration 0010_remove_social_features — nothing left to block the delete.)
  const { error } = await supabase.from("users").delete().eq("id", userId)
  if (error) {
    console.error("[account/delete] failed:", error.message)
    // They stay and can update. The playlist was just emptied, so it no longer matches the Feed it was made from.
    if (configured) await supabase.from("users").update({ playlist_artist_ids: null, ...(locked && { playlist_requested_at: null }) }).eq("id", userId)
    return apiError("Failed to delete account", 500)
  }

  console.log(`[account/delete] deleted userId=${userId}`)

  // No redirect: fetch would replay the DELETE against "/" (405). The client navigates; this only clears the cookie.
  await signOut({ redirect: false })
  return Response.json({ success: true }, { headers: { "set-cookie": signedOutCookie(request.url) } })
})
