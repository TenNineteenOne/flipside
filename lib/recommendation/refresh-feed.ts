import type { ServiceClient } from "@/lib/api/with-authed-route"
import { FeedQueue } from "@/lib/feed-queue"
import { fillArtistColours, fillArtistPictures } from "@/lib/feed/artist-pictures"
import { buildRecommendations } from "@/lib/recommendation/engine"
import { FEED_PLAY_THRESHOLD, type BuildResult } from "@/lib/recommendation/types"
import { weeklyOutcome } from "@/lib/recommendation/build-verdict"
import { fameToEngine } from "@/lib/settings/fame"
import { withinBudget } from "@/lib/within-budget"

/** Give the live queue's artists their pictures and cover colours. Never throws. */
export async function runColorPass(supabase: ServiceClient, userId: string): Promise<void> {
  const error = await new FeedQueue(supabase, userId).paint(async (rows) =>
    fillArtistColours(supabase, rows, await fillArtistPictures(supabase, rows.map((r) => r.artist_id))))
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
   * settles, then the colour pass. `opts.colours: false` skips the colour pass (a caller on a clock; the nightly job paints). A throw from the background tiers is caught and answers `failed`; the replacement
   * settling, "replace if full" and the colour pass can still throw. If the background tiers threw, "replace if full" stops
   * there: no replacement, no colour pass. Answers the build's outcome (`weeklyOutcome` in lib/recommendation/build-verdict.ts):
   * "fresh" only when "replace if full" replaced the queue; "down" for an outage, background tiers that threw or a deadline that cut them.
   */
  finish(by?: number, opts?: { colours?: boolean }): Promise<"fresh" | "thin" | "down">
}

/** How long an aborted build gets to stop its lookups and writes before the replacement settles. */
const STOP_GRACE_MS = 10_000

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
      if (failed && mode === "replace if full") return weeklyOutcome({ outage: !!build.sourceDown, failed, cut, fresh: false })
      // An outage can cut the rest of the build short: a few cards must not cost the user a full queue.
      await replaced?.settle()
      // Tier 1 wrote nothing, so the old queue stayed: once the rest wrote something, it goes as tier 1's would have.
      if (mode === "replace now" && !replaced) await queue.replaceLate(genStart)
      const fresh = mode === "replace if full" ? await queue.replaceIfFull(genStart) : false
      // `colours: false` for a caller on a clock (the weekly playlist): the nightly job paints what is left.
      if (colours) await runColorPass(supabase, user.id)
      return weeklyOutcome({ outage: !!build.sourceDown, failed, cut, fresh })
    },
  }
}

/**
 * What the Feed's Regenerate does, start to finish, for a scheduled job. "thin": too little came back, and the old
 * queue stays. "down": the same, because the build failed or a music service did not answer (`FeedBuild.finish`).
 */
export async function regenerateFeed(supabase: ServiceClient, userId: string, fameLevel: number, by?: number): Promise<"fresh" | "thin" | "down"> {
  let build: FeedBuild
  try {
    build = await buildFeed(supabase, { id: userId, fame_level: fameLevel }, "replace if full")
  } catch (err) {
    console.error(`[weekly-feed] build failed err="${err instanceof Error ? err.message : err}"`)
    return "down"
  }
  return build.finish(by)
}
