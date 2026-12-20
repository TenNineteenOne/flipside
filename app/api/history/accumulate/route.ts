import { apiError } from "@/lib/errors"
import { createServiceClient } from "@/lib/supabase/server"
import { withAuthedCsrfRoute } from "@/lib/api/with-authed-route"
import { PULL_COOLDOWN_MS, pullHistory } from "@/lib/history/pull"
import { sourceErrorText } from "@/lib/history/source-status"
import { decryptUsername } from "@/lib/crypto/username"
import { claimCooldown } from "@/lib/cooldown"
import { after } from "next/server"

/** The slow half of a pull runs after the response. */
export const maxDuration = 300
type Source = "lastfm" | "statsfm"

// withAuthedCsrfRoute (not withAuthedJsonRoute): an invalid/missing body here
// falls through to the "source must be..." validation error rather than the
// wrapper's generic "Invalid JSON" — body-parsing stays local to preserve
// that exact message.
export const POST = withAuthedCsrfRoute(async ({ userId, request }): Promise<Response> => {
  let source: Source
  try {
    const body = (await request.json().catch(() => ({}))) as { source?: unknown }
    if (body.source !== "lastfm" && body.source !== "statsfm") {
      return apiError("source must be 'lastfm' or 'statsfm'", 400)
    }
    source = body.source
  } catch {
    return apiError("Invalid JSON body", 400)
  }

  const supabase = createServiceClient()

  const { data: user, error: userError } = await supabase
    .from("users")
    .select("lastfm_username, statsfm_username")
    .eq("id", userId)
    .maybeSingle()

  if (userError) {
    console.error("[history/accumulate] User lookup error:", userError.message)
    return apiError("Failed to load user profile", 500)
  }
  if (!user) return apiError("User not found", 401)

  const storedUsername = source === "lastfm" ? user.lastfm_username : user.statsfm_username
  const cooldownField = source === "lastfm" ? "last_accumulated_lastfm_at" : "last_accumulated_statsfm_at"

  if (!storedUsername) {
    return apiError(`No ${source === "lastfm" ? "Last.fm" : "stats.fm"} account connected`, 400)
  }

  let username: string | null
  try {
    username = decryptUsername(storedUsername)
  } catch (err) {
    console.error(`[history/accumulate] ${source} decrypt failed userId=${userId} err="${err instanceof Error ? err.message : err}"`)
    return apiError(`${source === "lastfm" ? "Last.fm" : "stats.fm"} sync failed. Check your username in Settings.`, 500)
  }
  if (!username) {
    return apiError(`No ${source === "lastfm" ? "Last.fm" : "stats.fm"} account connected`, 400)
  }

  // Atomic claim BEFORE the sync, so a double-click can't run two syncs (and
  // double-bump play_count). A failed pull shortens the wait to 1 minute rather
  // than clearing it, so a bogus username can't loop outbound calls.
  if ((await claimCooldown(supabase, userId, cooldownField, PULL_COOLDOWN_MS)) === "cooling") {
    return apiError("Please wait before syncing again", 429)
  }

  const { finish, ...status } = await pullHistory(supabase, userId, source, username, storedUsername)
  if (status.error) {
    return Response.json({ error: sourceErrorText(status.error, source === "lastfm" ? "Last.fm" : "stats.fm"), history: status }, { status: 502 })
  }
  if (!status.at) return apiError("Your username changed during the sync. The new one syncs by itself.", 409)
  after(finish)
  return Response.json({ success: true, history: status })
})
