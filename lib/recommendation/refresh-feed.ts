import type { ServiceClient } from "@/lib/api/with-authed-route"
import { extractArtistColor } from "@/lib/colour-extraction"
import { FeedQueue, type LiveRow } from "@/lib/feed-queue"
import { fillArtistPictures } from "@/lib/feed/artist-pictures"
import type { Artist } from "@/lib/music-provider/types"
import { buildRecommendations } from "@/lib/recommendation/engine"
import { FEED_PLAY_THRESHOLD, type BuildResult } from "@/lib/recommendation/types"
import { fameToEngine } from "@/lib/settings/fame"
import { withinBudget } from "@/lib/within-budget"

/** Run an array of async tasks with a maximum concurrency of `limit`. */
async function pLimit<T>(
  tasks: (() => Promise<T>)[],
  limit: number
): Promise<T[]> {
  const results: T[] = []
  let index = 0

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (index < tasks.length) {
      const i = index++
      try {
        results[i] = await tasks[i]()
      } catch (err) {
        console.error(`[pLimit] task ${i} failed:`, err instanceof Error ? err.message : err)
      }
    }
  })

  await Promise.all(workers)
  return results
}

/** Artist id → cover colour for these rows, worked out and stored on `artists` where it is missing. */
async function runColorExtraction(supabase: ServiceClient, cachedRecs: LiveRow[]): Promise<Map<string, string | null>> {
  const artistIds = cachedRecs.map((r) => r.artist_id)
  const pictures = await fillArtistPictures(supabase, artistIds)
  const { data: cacheRows, error: colorReadErr } = await supabase
    .from("artists")
    .select("id, artist_color")
    .in("id", artistIds)

  // An unreadable colour map would make every row "need colour" and refetch
  // every image; skip this pass instead (missing colours fall back to a hue).
  if (colorReadErr) {
    console.error(`[generate] color-read-fail err=${colorReadErr.message}`)
    return new Map()
  }

  const colorMap = new Map<string, string | null>()
  for (const row of cacheRows ?? []) {
    colorMap.set(row.id, row.artist_color ?? null)
  }

  const needsColor = cachedRecs.filter((r) => {
    const c = colorMap.get(r.artist_id)
    return !c || c.toLowerCase() === "#8b5cf6"
  })

  if (needsColor.length > 0) {
    const colorTasks = needsColor.map((r) => async () => {
      const artistData = r.artist_data as Artist | null
      const imageUrl = pictures.get(r.artist_id) ?? artistData?.imageUrl
      if (!imageUrl) return

      const color = await extractArtistColor(imageUrl)
      colorMap.set(r.artist_id, color)

      const { error: colorErr } = await supabase
        .from("artists")
        .update({ artist_color: color })
        .eq("id", r.artist_id)

      if (colorErr) {
        console.error(`[generate] color-update-fail id=${r.artist_id} err=${colorErr.message}`)
      }
    })
    await pLimit(colorTasks, 5)
  }

  return colorMap
}

/** Give the live queue's artists their pictures and cover colours. Never throws. */
export async function runColorPass(supabase: ServiceClient, userId: string): Promise<void> {
  const error = await new FeedQueue(supabase, userId).paint((rows) => runColorExtraction(supabase, rows))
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
   * The rest, in the one order: the background tiers (cut short after `budgetMs`, if given), then the replacement
   * settles, then the colour pass. Never throws. `failed`: the background tiers threw ("replace if full" then stops
   * there: no replacement, no colour pass). `fresh`: "replace if full" replaced the queue.
   */
  finish(budgetMs?: number): Promise<{ failed: boolean; fresh: boolean }>
}

/** One Feed build for one person, in `mode`. Rejects if the build fails before it wrote anything. */
export async function buildFeed(supabase: ServiceClient, user: { id: string; fame_level: unknown }, mode: FeedBuildMode): Promise<FeedBuild> {
  const { popularityCurve, undergroundMode } = fameToEngine(user.fame_level)
  const queue = new FeedQueue(supabase, user.id)
  const genStart = Date.now()
  const build = await buildRecommendations({ userId: user.id, playThreshold: FEED_PLAY_THRESHOLD, popularityCurve, undergroundMode })
  // Only if this build wrote or re-queued something, so a failed or empty build never leaves the user with nothing.
  // Every row the build wrote carries created_at >= genStart.
  const replaced = mode === "replace now" && (build.count > 0 || (build.requeued ?? 0) > 0) ? await queue.replaceNow(genStart) : null
  return {
    ...build,
    async finish(budgetMs) {
      // One continuation: tier 2 and the secondary pool (a no-op when the pipeline failed early), then every confirmed
      // preview of every soften run is persisted (#162). The flush runs even when the secondary pass throws.
      let failed = false
      try {
        const done = build.finish().then(() => true)
        const finished = budgetMs === undefined ? await done : await withinBudget(done, budgetMs)
        if (!finished) console.error(`[feed-build] background-cut userId=${user.id} budget=${budgetMs}ms`)
      } catch (err) {
        failed = true
        console.error(`[feed-build] background-fail userId=${user.id} mode="${mode}" err="${err instanceof Error ? err.message : err}"`)
      }
      if (failed && mode === "replace if full") return { failed, fresh: false }
      // An outage can cut the rest of the build short: a few cards must not cost the user a full queue.
      await replaced?.settle()
      const fresh = mode === "replace if full" ? await queue.replaceIfFull(genStart) : false
      await runColorPass(supabase, user.id)
      return { failed, fresh }
    },
  }
}

/**
 * What the Feed's Regenerate does, start to finish, for a scheduled job. "thin": too little came back, and the old
 * queue stays. "down": the same, because the build failed or a music service did not answer.
 */
export async function regenerateFeed(supabase: ServiceClient, userId: string, fameLevel: number): Promise<"fresh" | "thin" | "down"> {
  let build: FeedBuild
  try {
    build = await buildFeed(supabase, { id: userId, fame_level: fameLevel }, "replace if full")
  } catch (err) {
    console.error(`[weekly-feed] build failed err="${err instanceof Error ? err.message : err}"`)
    return "down"
  }
  const { failed, fresh } = await build.finish()
  return fresh ? "fresh" : failed || build.sourceDown ? "down" : "thin"
}
