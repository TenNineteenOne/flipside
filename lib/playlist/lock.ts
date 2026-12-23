import type { ServiceClient } from "@/lib/api/with-authed-route"
import { claimCooldown } from "@/lib/cooldown"
import { MAX_DURATION_S } from "@/lib/run-clock"

/** One update at a time per user: released when it ends, and longer than any run in case it never does. */
const LOCK_MS = 10 * 60_000
/** A lock older than this is not a running update (Spotify asked us to back off, or the run was killed): playlist/send's whole run. */
const RUN_MS = MAX_DURATION_S["api/playlist/send"] * 1000
/** A second press (after a reload, or on another device) waits this long for the one that is running. */
const JOIN_MS = 60_000
/** A turn that stays alive stamps itself this often, so it never ages past RUN_MS while it runs. */
const HEARTBEAT_MS = RUN_MS / 2

/**
 * How a turn ends. The stamp left behind is also the weekly job's queue order (`playlist_requested_at` ascending, nulls
 * first), so the outcome decides where the user goes in it:
 * - "done": free at once; null, so first in the queue.
 * - "failed": free at once, but dated past the lock, so after those never tried (the job tries the longest-ago first).
 * - "back off": Spotify asked us to: held for the rest of LOCK_MS so the button does not hammer it, but dated past
 *   RUN_MS so nobody waits for it.
 */
export type TurnOutcome = "done" | "failed" | "back off"

/** One user's turn at their playlist: the only writer of `playlist_requested_at`. */
export interface PlaylistTurn {
  /** Stamp the lock again, so a long turn never looks stale (older than RUN_MS) to someone waiting. False: the stamp failed. */
  keepAlive(): Promise<boolean>
  /** End the turn (and its heartbeat). Never throws; a failed write is logged (the lock then frees itself after LOCK_MS). */
  release(outcome: TurnOutcome): Promise<void>
}

const STAMP: Record<TurnOutcome, () => string | null> = {
  done: () => null,
  failed: () => new Date(Date.now() - LOCK_MS - 1000).toISOString(),
  "back off": () => new Date(Date.now() - RUN_MS - 1000).toISOString(),
}

function turn(supabase: ServiceClient, userId: string, stayAlive: boolean): PlaylistTurn {
  const stamp = async (at: string | null) => (await supabase.from("users").update({ playlist_requested_at: at }).eq("id", userId)).error
  let beat: Promise<unknown> | undefined
  const self: PlaylistTurn = {
    async keepAlive() {
      const error = await stamp(new Date().toISOString())
      if (error) console.error(`[playlist-lock] restamp failed err="${error.message}"`)
      return !error
    },
    async release(outcome) {
      clearInterval(heartbeat)
      await beat?.catch(() => {}) // a restamp already sent must land first, or it would leave the lock looking held
      const error = await stamp(STAMP[outcome]())
      if (error) console.error(`[playlist-lock] release failed outcome="${outcome}" err="${error.message}"`)
    },
  }
  // shortcut: a turn that throws before its release keeps beating until the invocation ends (the lock is held then anyway).
  const heartbeat = stayAlive ? setInterval(() => (beat = self.keepAlive()), HEARTBEAT_MS) : undefined
  heartbeat?.unref?.()
  return self
}

/**
 * Claim the user's turn. `wait`: wait up to JOIN_MS for a running update to finish (the button, an account delete);
 * without it a held lock is "busy" at once (the weekly job). "busy": still held after the wait, or stale (a back-off);
 * "gone": the account no longer exists (only when waiting: without it a missing row is "busy"). `stayAlive`: the turn
 * stamps itself every HEARTBEAT_MS until released, for a turn that can outlast RUN_MS (the weekly job's top-up).
 */
export async function claimTurn(supabase: ServiceClient, userId: string, { wait, stayAlive = false }: { wait: boolean; stayAlive?: boolean }): Promise<PlaylistTurn | "busy" | "gone"> {
  const until = Date.now() + JOIN_MS
  for (;;) {
    if ((await claimCooldown(supabase, userId, "playlist_requested_at", LOCK_MS)) === "claimed") return turn(supabase, userId, stayAlive)
    if (!wait) return "busy"
    const { data, error } = await supabase.from("users").select("playlist_requested_at").eq("id", userId).maybeSingle()
    if (!error && !data) return "gone"
    const started = data?.playlist_requested_at ? Date.parse(data.playlist_requested_at) : Date.now() // null: just released
    if (error || Date.now() - started > RUN_MS || Date.now() >= until) return "busy"
    await new Promise((r) => setTimeout(r, 1500))
  }
}
