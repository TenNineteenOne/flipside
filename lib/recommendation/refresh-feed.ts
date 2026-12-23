import type { ServiceClient } from "@/lib/api/with-authed-route"
import { FeedQueue } from "@/lib/feed-queue"
import { fillArtistColours, fillArtistPictures } from "@/lib/feed/artist-pictures"
import { buildRecommendations } from "@/lib/recommendation/engine"
import { FEED_PLAY_THRESHOLD, type BuildResult } from "@/lib/recommendation/types"
import { fameToEngine } from "@/lib/settings/fame"
import { withinBudget } from "@/lib/within-budget"
import { STOP_GRACE_MS } from "@/lib/run-clock"
import { after } from "next/server"

/** Give the live queue's artists their pictures and cover colours. Never throws. No batch starts after `deadline` (epoch ms). */
export async function runColorPass(supabase: ServiceClient, userId: string, deadline = Infinity): Promise<void> {
  if (Date.now() >= deadline) return // the nightly job paints what is left
  const error = await new FeedQueue(supabase, userId).paint(async (rows) =>
    fillArtistColours(supabase, rows, await fillArtistPictures(supabase, rows.map((r) => r.artist_id), deadline), deadline))
  if (error) console.error(`[generate] colour pass read failed err="${error.message}"`)
}

/**
 * What a Feed build does to the queue already there:
 * - "append": nothing; the new cards join it (Generate, the weekly playlist's top-up).
 * - "replace now": Regenerate. Someone is waiting, so the old queue is set aside as soon as the build wrote or
 *   re-queued something, before the background tiers; it settles once they are done (#285).
 * - "replace if full": the weekly Feed job. Nobody is waiting, so the old queue goes only once the whole build is in,
 *   and only if the new one fills the Feed.
 */
export type FeedBuildMode = "append" | "replace now" | "replace if full"

export interface FeedBuild extends Omit<BuildResult, "finish"> {
  /**
   * The rest, in the one order: the background tiers (aborted `STOP_GRACE_MS` before the absolute deadline `by`, if given, and waited for), then the replacement
   * settles, then the colour pass (no batch of it starts after `by`: one ends at most 13 s later). `opts.colours: false` skips the colour pass (a caller on a clock; the nightly job paints). A throw from the background tiers is caught and answers `failed`; the replacement
   * settling, "replace if full" and the colour pass can still throw. `failed`: the background tiers threw ("replace if full" then stops
   * there: no replacement, no colour pass). `fresh`: "replace if full" replaced the queue. `cut`: the deadline stopped the background tiers.
   */
  finish(by?: number, opts?: { colours?: boolean }): Promise<{ failed: boolean; fresh: boolean; cut: boolean }>
  /**
   * For an "append" or "replace if full" build given up on: its background tiers are aborted at once and its confirms
   * flushed; no replacement, no colour pass. Never throws.
   */
  stop(): Promise<void>
}

/** One Feed build for one person, in `mode`. Rejects if the build fails before it wrote anything. */
export async function buildFeed(supabase: ServiceClient, user: { id: string; fame_level: unknown }, mode: FeedBuildMode): Promise<FeedBuild> {
  const { popularityCurve, undergroundMode } = fameToEngine(user.fame_level)
  const queue = new FeedQueue(supabase, user.id)
  const genStart = Date.now()
  // A replacing build in an outage must not swap a queue they have for a cold-start Feed (#349).
  const keepQueue = mode !== "append" && (await queue.hasLive())
  const build = await buildRecommendations({ userId: user.id, playThreshold: FEED_PLAY_THRESHOLD, popularityCurve, undergroundMode, keepQueue })
  // Only if this build wrote or re-queued something, so a failed or empty build never leaves the user with nothing.
  // Every row the build wrote carries created_at >= genStart.
  const replaced = mode === "replace now" && (build.count > 0 || (build.requeued ?? 0) > 0) ? await queue.replaceNow(genStart) : null
  return {
    ...build,
    async finish(by, { colours = true } = {}) {
      // One continuation: tier 2 and the secondary pool (a no-op when the pipeline failed early), then every confirmed
      // preview of every soften run is persisted (#162). The flush runs even when the secondary pass throws.
      // Past the budget the background tiers get an abort and are waited for (they stop at their next lookup or write),
      // so nothing is written after the replacement settles (#352).
      let failed = false
      let cut = false
      const stop = new AbortController()
      try {
        const done = build.finish(stop.signal).then(() => true)
        // `by` is epoch ms, so the time the blocking part already took is not given twice: abort at by - grace, stopped by `by`.
        if (by === undefined) await done
        else if (!(await withinBudget(done, Math.max(0, by - STOP_GRACE_MS - Date.now())))) {
          console.error(`[feed-build] background-cut userId=${user.id} by=${by}`)
          cut = true
          stop.abort()
          // shortcut: a lookup already sent can outlast the grace, and its write is then not waited for; a build-finished stamp would need a migration.
          await withinBudget(done, Math.max(0, by - Date.now()))
        }
      } catch (err) {
        failed = true
        console.error(`[feed-build] background-fail userId=${user.id} mode="${mode}" err="${err instanceof Error ? err.message : err}"`)
      }
      if (failed && mode === "replace if full") return { failed, fresh: false, cut }
      // An outage can cut the rest of the build short: a few cards must not cost the user a full queue.
      await replaced?.settle()
      // Tier 1 wrote nothing, so the old queue stayed: once the rest wrote something, it goes as tier 1's would have.
      if (mode === "replace now" && !replaced) await queue.replaceLate(genStart)
      const fresh = mode === "replace if full" ? await queue.replaceIfFull(genStart) : false
      // `colours: false` for a caller on a clock (the weekly playlist): the nightly job paints what is left.
      if (colours) await runColorPass(supabase, user.id, by)
      return { failed, fresh, cut }
    },
    async stop() {
      const halt = new AbortController()
      halt.abort()
      await build.finish(halt.signal).catch((err) => console.error(`[feed-build] stop-fail userId=${user.id} err="${err instanceof Error ? err.message : err}"`))
    },
  }
}

/**
 * A build given up on: stopped (`FeedBuild.stop`) once it returns. In a request, inside `after()`, so the invocation
 * waits for it (up to maxDuration) instead of freezing it or letting it resume later, after the claim was released.
 * Outside one (scripts, unit tests) it just runs.
 */
export function stopWhenBack(pending: Promise<FeedBuild>): void {
  const task = () => pending.then((late) => late.stop(), () => {})
  try {
    after(task)
  } catch {
    void task() // `after` was called outside a request scope
  }
}

/**
 * What the Feed's Regenerate does, start to finish, for a scheduled job. "thin": too little came back, and the old
 * queue stays. "down": the same, because the build failed, a music service did not answer, or the blocking part
 * ran past `by` (it counts against the same deadline; the build is then stopped when it returns).
 */
export async function regenerateFeed(supabase: ServiceClient, userId: string, fameLevel: number, by?: number): Promise<"fresh" | "thin" | "down"> {
  let build: FeedBuild | undefined
  const pending = buildFeed(supabase, { id: userId, fame_level: fameLevel }, "replace if full")
  try {
    build = by === undefined ? await pending : await withinBudget(pending, Math.max(0, by - Date.now()))
  } catch (err) {
    console.error(`[weekly-feed] build failed err="${err instanceof Error ? err.message : err}"`)
    return "down"
  }
  if (!build) {
    // shortcut: tier 1 has no abort, so it runs on until it returns (then stopped); an abort for it would go through the engine.
    console.error(`[weekly-feed] blocking-cut userId=${userId} by=${by}`)
    stopWhenBack(pending)
    return "down"
  }
  const { failed, fresh, cut } = await build.finish(by)
  // A build the deadline cut is thin because of the clock, not the user: it is tried again, like an outage (#349).
  return fresh ? "fresh" : failed || cut || build.sourceDown ? "down" : "thin"
}
