"use client"

import { useCallback, useEffect, useRef } from "react"
import { createPoller } from "@/lib/client/poll"

// Minimal shape needed from the GET /api/recommendations response (a
// CardArtist[] — lib/cards/card-artist.ts) without coupling to it.
export interface FeedRec {
  id: string
  topTracks?: ReadonlyArray<{ previewUrl: string | null }>
}

/**
 * Returns true if a recommendation has at least one track with a playable
 * preview URL. Mirrors the `hasPlayablePreview` check from confirm-previews.ts
 * inlined here so this module stays client-safe (no server-only deps).
 */
export function isPlayable(rec: FeedRec): boolean {
  const tracks = rec.topTracks
  return !!tracks && tracks.some((t) => t.previewUrl != null && t.previewUrl !== "")
}

/**
 * Pure selector: from a batch of fetched recs, return only those that are:
 *   - playable (has ≥1 track with non-empty previewUrl)
 *   - not already in seenIds
 * Returned in the same order as `fetched`.
 */
export function selectNewPlayable(seenIds: Set<string>, fetched: FeedRec[]): FeedRec[] {
  return fetched.filter((r) => !seenIds.has(r.id) && isPlayable(r))
}

const POLL_INTERVAL_MS = 2500
/** 20 s: the server writes the rest of a build in one go, and a single slow preview lookup can take 8 s to give up. */
const MAX_IDLE_POLLS = 8
/** A failed answer (expired session) counts for this many, so three of them stop the poller. */
const FAILED_POLL_COST = 3
const HARD_CEILING_MS = 60_000
const RESTART_TARGET_BUMP = 20

export interface FeedFillController {
  /**
   * (Re)start the poller. Clears any live interval, resets the idle counter
   * and the 60s ceiling clock, and arms a fresh interval — seenIds/shownCount
   * are NOT reset, so dedupe and progress persist across restarts. Works even
   * if the poller never auto-started (e.g. initial count was already ≥
   * targetCount).
   *
   * Design decision: a restart sets a new target of
   * `shownCount + RESTART_TARGET_BUMP`, extending past the original
   * targetCount. restart() is meant to be called right after the caller
   * explicitly asked for more (e.g. POST /api/recommendations/generate) —
   * the original target no longer reflects intent once the user has asked
   * for another batch.
   *
   * `shownIds`: the list was replaced, and only these are on screen now. Without it a card from the
   * old list that the new batch brings back would be skipped as already shown.
   */
  restart: (shownIds?: string[]) => void
  /** Stop polling and clear any live interval. */
  stop: () => void
}

export interface CreateFeedFillControllerOpts<R extends FeedRec> {
  /** IDs already shown when the controller is created. */
  initialIds: string[]
  /** Stop polling once this many recs are shown (inclusive). */
  targetCount: number
  /** Called with newly-available recs to append to the feed. */
  onAppend: (recs: R[]) => void
  /** Override for testing; defaults to the global fetch. */
  fetchImpl?: typeof fetch
}

/**
 * Framework-free polling engine behind useFeedFill. Kept separate from React
 * so the polling/stop/restart logic is unit-testable without a DOM.
 *
 * Polls GET /api/recommendations every ~2500ms. On each tick, filters to
 * playable recs not already in the seen set and appends them via `onAppend`.
 *
 * Stops when:
 *   - shown count ≥ target (targetCount, or the restart()-extended target)
 *   - 8 consecutive polls added nothing new, or 3 failed with a non-ok status (idle)
 *   - 60s hard ceiling elapsed (measured from start, or from the last restart()),
 *     after one final poll
 *   - stop() is called (e.g. on unmount)
 *
 * Never throws on fetch failures — skips that tick silently (a thrown final
 * GET is retried once). Mechanics live in createPoller (lib/client/poll.ts).
 *
 * Auto-starts if `initialIds.length < targetCount`.
 */
export function createFeedFillController<R extends FeedRec>({
  initialIds,
  targetCount,
  onAppend,
  fetchImpl = fetch,
}: CreateFeedFillControllerOpts<R>): FeedFillController {
  const seenIds = new Set<string>(initialIds)
  let shownCount = initialIds.length
  let idleCount = 0
  let target = targetCount

  // Resolves true to stop: target reached, or idle.
  const poller = createPoller({
    intervalMs: POLL_INTERVAL_MS,
    async check(isLive) {
      if (shownCount >= target) return true

      const res = await fetchImpl("/api/recommendations")
      // A superseded (restart) or stopped run must not touch the shared counters or append.
      if (!isLive()) return false
      // A non-ok answer (e.g. 401 after the session expired) is an idle poll, not a free retry.
      if (!res.ok) return (idleCount += FAILED_POLL_COST) >= MAX_IDLE_POLLS

      const data = (await res.json().catch(() => ({}))) as { recommendations?: R[] }
      if (!isLive()) return false
      const newRecs = selectNewPlayable(seenIds, data.recommendations ?? []) as R[]

      if (newRecs.length === 0) return ++idleCount >= MAX_IDLE_POLLS

      idleCount = 0
      for (const r of newRecs) seenIds.add(r.id)
      shownCount += newRecs.length
      onAppend(newRecs)
      return shownCount >= target
    },
  })

  function start() {
    idleCount = 0
    poller.start(Date.now() + HARD_CEILING_MS)
  }

  function restart(shownIds?: string[]) {
    if (shownIds) {
      seenIds.clear()
      for (const id of shownIds) seenIds.add(id)
      shownCount = shownIds.length
    }
    target = shownCount + RESTART_TARGET_BUMP
    start()
  }

  if (initialIds.length < targetCount) {
    start()
  }

  return { restart, stop: poller.stop }
}

export interface UseFeedFillOpts<R extends FeedRec> {
  /** IDs already shown when the component mounts. */
  initialIds: string[]
  /** Stop polling once this many recs are shown (inclusive). */
  targetCount: number
  /** Called with newly-available recs to append to the feed. */
  onAppend: (recs: R[]) => void
}

export interface UseFeedFillResult {
  /** See FeedFillController.restart. */
  restart: (shownIds?: string[]) => void
}

/**
 * React glue around createFeedFillController: creates one controller per
 * mount (seeded from the first render's initialIds/targetCount) and tears it
 * down on unmount. See createFeedFillController for the polling/stop rules,
 * and UseFeedFillResult/restart for how to resume/extend polling after an
 * explicit user action.
 */
export function useFeedFill<R extends FeedRec>({
  initialIds,
  targetCount,
  onAppend,
}: UseFeedFillOpts<R>): UseFeedFillResult {
  const onAppendRef = useRef(onAppend)
  onAppendRef.current = onAppend // eslint-disable-line react-hooks/refs -- latest-callback ref

  const controllerRef = useRef<FeedFillController | null>(null)

  useEffect(() => {
    const controller = createFeedFillController<R>({
      initialIds,
      targetCount,
      onAppend: (recs) => onAppendRef.current(recs),
    })
    controllerRef.current = controller

    return () => {
      controller.stop()
      controllerRef.current = null
    }
    // Mount-only: stable initialIds/targetCount from first render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const restart = useCallback((shownIds?: string[]) => {
    controllerRef.current?.restart(shownIds)
  }, [])

  return { restart }
}
