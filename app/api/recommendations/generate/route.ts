import { createServiceClient } from "@/lib/supabase/server"
import { apiError, apiUnauthorized, dbError } from "@/lib/errors"
import { withAuthedCsrfRoute } from "@/lib/api/with-authed-route"
import { FeedQueue } from "@/lib/feed-queue"
import { formatGenTiming } from "@/lib/recommendation/gen-timing"
import { fameToEngine } from "@/lib/settings/fame"
import { newCallCounts, snapshotCalls, withCallCounts } from "@/lib/metrics/api-call-counter"
import { buildFeed } from "@/lib/recommendation/refresh-feed"
import { runClock } from "@/lib/run-clock"
import { after, type NextRequest } from "next/server"

// The blocking buildRecommendations() call plus after()'s background
// finish()/color-extraction work can run long; give it the full
// Hobby/Fluid function budget (F-hardening).
export const maxDuration = 300
/**
 * Left of the run when the background part must be stopped (its abort comes STOP_GRACE_MS earlier): for the restore and
 * colours (#285). A Regenerate whose blocking part ends later appends instead of setting the old queue aside.
 */
const AFTER_BUILD_MS = 30_000

export const POST = withAuthedCsrfRoute(async ({ userId, request }): Promise<Response> => {
  // shortcut: starts after withAuthedCsrfRoute's auth round trip, so AFTER_BUILD_MS also covers that (the after() path ends ~283 s); start it in the wrapper if auth gets slow.
  const clock = runClock("api/recommendations/generate")
  const req = request as NextRequest

  const supabase = createServiceClient()
  const queue = new FeedQueue(supabase, userId)

  // Replace mode: swap the unseen queue for a fresh batch (the Feed's
  // Regenerate), so newly-added anchors take immediate effect.
  const replace = req.nextUrl.searchParams.get("replace") === "true"

  // ── [SECURITY PATCH] Algorithmic Queue Capacity DoS limit ──
  // Restricts bad actors from infinitely looping the background engine, but allows up to 60 unseen artists to queue.
  // Counts only UNEXPIRED unseen rows — the same set the feed is
  // filled from; counting expired rows left returning users stuck at an empty
  // feed behind a "queue full" 429. A read keyed on the authed userId, so it
  // runs alongside the user-row read; checked BEFORE the cooldown claim so a
  // queue-full 429 doesn't burn the 30s cooldown.
  const queueFullPromise = replace ? null : queue.isFull()

  // #205: fame_level is the one popularity setting; the play threshold is a
  // fixed constant. Wander farther (far pool + 2nd similarity hop) is always on
  // (users.adventurous, play_threshold / popularity_curve /
  // underground_mode / deep_discovery are retired, kept for rollback).
  const [{ data: user, error: userError }, anyFull] = await Promise.all([
    supabase
      .from("users")
      .select("id, fame_level")
      .eq("id", userId)
      .maybeSingle(),
    queueFullPromise,
  ])

  if (userError) return dbError(userError, "generate/user")
  // Row gone (account deleted on another device): 401 so the client signs out (#222).
  if (!user) return apiUnauthorized()

  const { undergroundMode } = fameToEngine(user.fame_level)

  // Underground only hides famous artists from the Feed: a queue full of those must not stop the build that
  // finds ones it shows (#285). Counted again only then.
  const queueFull = anyFull?.full && undergroundMode ? await queue.isFull({ underground: true }) : anyFull
  if (queueFull) {
    if (queueFull.error) {
      console.error("[generate] failed to check queue limit", queueFull.error)
    }

    if (queueFull.full) {
      return apiError("Your discovery queue is full. Please review some artists before generating more.", 429)
    }
  }

  // Per-user cooldown: 30 seconds between generate requests (an atomic claim on the build stamp).
  const claim = await queue.claimBuild(30_000)
  if (!claim) {
    return apiError("Please wait before generating more recommendations", 429)
  }
  // A build that failed gives the cooldown back once no part of it runs: Try again is not refused over a build that has
  // stopped, and does not stack a second one on its background part (#256).
  const giveBack = () => claim.release(new Date(Date.now() - 60_000))

  try {
    // Note: For the normal append path, we no longer delete the unseen cache entries.
    // This allows users to request "more" natively and gracefully append them to their existing batch.
    // Replace mode drops the old unseen rows below, once the new batch has landed.

    // This build's own API call counts (an overlapping build counts its own).
    // The snapshot below captures only the critical-path calls; background
    // after() work runs after logging and is intentionally excluded.
    const calls = newCallCounts()
    const genStart = Date.now()
    // Replace: the old queue is set aside once the build wrote something, before the background tiers (#285).
    const build = await withCallCounts(calls, () => buildFeed(supabase, user, replace ? "replace now" : "append", clock.by(AFTER_BUILD_MS)))
    const { count: recCount, requeued, pending, sourceDown, metrics } = build
    // The build verdict's outage (lib/recommendation/build-verdict.ts). Never once something was written or re-queued:
    // a Regenerate has then already set the old queue aside, and the cards are there to show.
    const down = sourceDown && recCount === 0 && !requeued

    // Snapshot before logging — after() work runs after this point and is excluded.
    const apiCalls = snapshotCalls(calls)
    console.log(formatGenTiming({
      userId: user.id,
      // Stage clocks overlap (bleed runs alongside primary), so they don't sum to total.
      phases: Object.fromEntries(
        Object.entries({
          firstBatch: metrics.firstBatchMs,
          primary: metrics.primaryMs,
          preview: metrics.previewMs,
          gather: metrics.gatherMs,
          similar: metrics.similarMs,
          exclusions: metrics.exclusionsMs,
          bleed: metrics.bleedMs,
          // Far pool (Wander farther): fetch wall-clock, and how long tier 1 blocked on it (absent when the first cards went out early, #163).
          far: metrics.farMs,
          farWait: metrics.farWaitMs,
          farTimeout: metrics.farTimedOut ? 1 : undefined,
          bleedTimeout: metrics.bleedTimedOut ? 1 : undefined,
        }).filter((e): e is [string, number] => e[1] !== undefined),
      ),
      totalMs: Date.now() - genStart,
      misses: metrics.misses,
      itunesCalls: apiCalls.itunes,
      deezerCalls: apiCalls.deezer,
      lastfmCalls: apiCalls.lastfm,
    }))

    // Colour extraction and secondary candidate resolution run AFTER the
    // response returns so the feed renders as soon as the initial cache is
    // written. Previews are now confirmed and baked into artist_data during
    // resolution (so there's no background track pre-warm — the old prewarm
    // raced the user and is gone). Missing colours fall back to a
    // deterministic name-hash hue.
    after(() => withCallCounts(calls, async () => {
      // The rest of the build, its replacement settling, then colours (the order is buildFeed's).
      try {
        await build.finish(clock.by(AFTER_BUILD_MS))
      } finally {
        if (down) await giveBack()
      }

      // Full-generation call counts (blocking + background). The [gen-timing]
      // log above snapshots only the blocking window; this exposes the true
      // per-gen iTunes/Deezer/Last.fm totals for the #162 measurement gate.
      const bgCalls = snapshotCalls(calls)
      console.log(`[gen-timing-bg] itunesCalls=${bgCalls.itunes} deezerCalls=${bgCalls.deezer} lastfmCalls=${bgCalls.lastfm.total}`)
    }))

    if (down) return apiError("Our music source isn't answering right now. Try again in a few minutes.", 503)
    // X-Feed-Replaced: the old unrated queue was set aside, so the Feed's list is the new one even with count 0 (a build of
    // re-picked waiting rows). A header, not a body field: the feed-queue checks record the bodies.
    // X-Feed-Kept: some lookups failed, so the queue stayed as it was (the build verdict's "keep"): not "nothing fits".
    return Response.json({ success: true, count: recCount, pending }, { headers: { "X-Feed-Replaced": String(build.replaced), ...(build.kept && { "X-Feed-Kept": "true" }) } })
  } catch (err) {
    console.error(`[generate] fail err=${err instanceof Error ? err.message : err}`)
    // The blocking part threw, so after() was never given the background part: nothing of this build runs on.
    return giveBack().then(() => apiError("Recommendation generation failed", 500))
  }
})
