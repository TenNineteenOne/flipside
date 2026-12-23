import type { ServiceClient } from "@/lib/api/with-authed-route"
import { claimCooldown } from "@/lib/cooldown"
import { MAX_DURATION_S } from "@/lib/run-clock"

/** One update at a time per user: released when it ends, and longer than any run in case it never does. */
export const LOCK_MS = 10 * 60_000
/** A lock older than this is not a running update (Spotify asked us to back off, or the run was killed): playlist/send's whole run. */
const RUN_MS = MAX_DURATION_S["api/playlist/send"] * 1000
/** A second press (after a reload, or on another device) waits this long for the one that is running. */
const JOIN_MS = 60_000

/** A `playlist_requested_at` that keeps the lock for the rest of LOCK_MS but is old enough that nobody waits for it. */
export const backoffStamp = () => new Date(Date.now() - RUN_MS - 1000).toISOString()

/** A `playlist_requested_at` that frees the lock at once but still sorts the user after those never tried. */
export const freedStamp = () => new Date(Date.now() - LOCK_MS - 1000).toISOString()

/**
 * Claim the lock, waiting for a running update to finish. "busy": still held after the wait or stale
 * (a backoff); "gone": the account no longer exists.
 */
export async function claimTurn(supabase: ServiceClient, userId: string): Promise<"claimed" | "busy" | "gone"> {
  const until = Date.now() + JOIN_MS
  for (;;) {
    if ((await claimCooldown(supabase, userId, "playlist_requested_at", LOCK_MS)) === "claimed") return "claimed"
    const { data, error } = await supabase.from("users").select("playlist_requested_at").eq("id", userId).maybeSingle()
    if (!error && !data) return "gone"
    const started = data?.playlist_requested_at ? Date.parse(data.playlist_requested_at) : Date.now() // null: just released
    if (error || Date.now() - started > RUN_MS || Date.now() >= until) return "busy"
    await new Promise((r) => setTimeout(r, 1500))
  }
}
