import { createServiceClient } from "@/lib/supabase/server"
import { apiError, apiUnauthorized } from "@/lib/errors"
import { withAuthedCsrfRoute } from "@/lib/api/with-authed-route"
import { claimCooldown } from "@/lib/cooldown"
import { FeedQueue } from "@/lib/feed-queue"
import { buildRecommendations } from "@/lib/recommendation/engine"
import { formatGenTiming } from "@/lib/recommendation/gen-timing"
import { FEED_PLAY_THRESHOLD } from "@/lib/recommendation/types"
import { fameToEngine } from "@/lib/settings/fame"
import { resetCalls, snapshotCalls } from "@/lib/metrics/api-call-counter"
import { runColorPass } from "@/lib/recommendation/refresh-feed"
import { withinBudget } from "@/lib/within-budget"
import { after, type NextRequest } from "next/server"

// The blocking buildRecommendations() call plus after()'s background
// finish()/color-extraction work can run long; give it the full
// Hobby/Fluid function budget (F-hardening).
export const maxDuration = 300
/** The background part gets until this long after the request began; the rest is for the restore below (#285). */
const FINISH_BY_MS = 270_000

export const POST = withAuthedCsrfRoute(async ({ userId, request }): Promise<Response> => {
  const started = Date.now()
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

  if (userError) return apiError("User not found", 404)
  // Row gone (account deleted on another device): 401 so the client signs out (#222).
  if (!user) return apiUnauthorized()

  const { popularityCurve, undergroundMode } = fameToEngine(user.fame_level)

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

  // Per-user cooldown: 30 seconds between generate requests (atomic claim —
  // stamps last_generated_at in the same statement that checks it).
  if ((await claimCooldown(supabase, userId, "last_generated_at", 30_000)) === "cooling") {
    return apiError("Please wait before generating more recommendations", 429)
  }

  try {
    // Note: For the normal append path, we no longer delete the unseen cache entries.
    // This allows users to request "more" natively and gracefully append them to their existing batch.
    // Replace mode drops the old unseen rows below, once the new batch has landed.

    // Reset per-request API call counters before the blocking generate. The
    // snapshot below captures only the critical-path calls; background after()
    // work runs after logging and is intentionally excluded.
    resetCalls()
    const genStart = Date.now()
    const { count: recCount, requeued, pending, sourceDown, finish, softenedFilters, metrics } = await buildRecommendations({
      userId: user.id,
      playThreshold: FEED_PLAY_THRESHOLD,
      popularityCurve,
      undergroundMode,
    })
    // Replace: the old queue goes only now, and only if this build wrote or
    // re-queued something, so a failed or empty build never leaves the user
    // with nothing. Every row the build wrote carries created_at >= genStart.
    const replaced = replace && (recCount > 0 || (requeued ?? 0) > 0)
      ? await queue.replaceNow(genStart)
      : null

    // Snapshot before logging — after() work runs after this point and is excluded.
    const apiCalls = snapshotCalls()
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
          // Far pool (Wander farther): fetch wall-clock, and how long tier 1 blocked on it.
          far: metrics.farMs,
          farWait: metrics.farWaitMs,
          farTimeout: metrics.farTimedOut ? 1 : undefined,
          bleedTimeout: metrics.bleedTimedOut ? 1 : undefined,
        }).filter((e): e is [string, number] => e[1] !== undefined),
      ),
      totalMs: Date.now() - genStart,
      misses: metrics.misses,
      retries: metrics.retries,
      rateLimited: metrics.rateLimited,
      itunesCalls: apiCalls.itunes,
      spotifyCalls: apiCalls.spotify,
      deezerCalls: apiCalls.deezer,
      lastfmCalls: apiCalls.lastfm,
    }))

    // Colour extraction and secondary candidate resolution run AFTER the
    // response returns so the feed renders as soon as the initial cache is
    // written. Previews are now confirmed and baked into artist_data during
    // resolution (so there's no background track pre-warm — the old prewarm
    // raced the user and is gone). Missing colours fall back to a
    // deterministic name-hash hue.
    after(async () => {
      // One continuation: finish primary-to-20 (tier-2) and the secondary
      // pool (no-op when the pipeline failed early), then persist every
      // confirmed preview — across all soften runs — to artist_tracks_cache
      // (#162). The flush runs even when the secondary pass throws.
      try {
        const left = Math.max(0, started + FINISH_BY_MS - Date.now())
        const finished = await withinBudget(finish().then(() => true), left)
        if (!finished) console.error(`[generate] background-cut after=${Date.now() - started}ms`)
      } catch (err) {
        console.error(`[generate] background-fail err=${err instanceof Error ? err.message : err}`)
      }

      // An outage can cut the rest of the build short: a few cards must not cost the user a full queue.
      await replaced?.settle()

      // Full-generation call counts (blocking + background). The [gen-timing]
      // log above snapshots only the blocking window; this exposes the true
      // per-gen iTunes/Spotify totals for the #162 measurement gate.
      const bgCalls = snapshotCalls()
      console.log(`[gen-timing-bg] itunesCalls=${bgCalls.itunes} spotifyCalls=${bgCalls.spotify} deezerCalls=${bgCalls.deezer} lastfmCalls=${bgCalls.lastfm.total}`)

      await runColorPass(supabase, user.id)
    })

    if (sourceDown && recCount === 0 && !requeued) {
      return apiError("Our music source isn't answering right now. Try again in a few minutes.", 503)
    }
    return Response.json({ success: true, count: recCount, softenedFilters, pending })
  } catch (err) {
    console.error(`[generate] fail err=${err instanceof Error ? err.message : err}`)
    return apiError("Recommendation generation failed", 500)
  }
})
