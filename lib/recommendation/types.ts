import type { ArtistWithTracks } from '../music-provider/types'

export interface RecommendationInput {
  userId: string        // Supabase UUID
  playThreshold: number // FEED_PLAY_THRESHOLD (fixed since #205; users.play_threshold is retired)
  popularityCurve: number // from users.fame_level via fameToEngine — base `k` of k^popularity scoring
  /** The build replaces a queue the user has: during an outage it must not swap it for a cold-start Feed (#349). */
  keepQueue?: boolean
  /** Unrated cards are waiting in that queue (`FeedQueue.queueState`): only then does a lesser failure keep it unchanged. */
  cardsWaiting?: boolean
  undergroundMode?: boolean // fame_level 0: hard pop<=50 cap + discoveryScore penalty
}

/**
 * Surfaced alongside a BuildResult when we auto-softened filters because the
 * normal pipeline produced an empty pool. The client shows a matching toast
 * so the user knows the feed was widened for this batch.
 */
export interface SoftenedFilters {
  playThreshold: boolean
  coldStart: boolean
}

export interface ScoredArtist {
  artist: ArtistWithTracks
  score: number
  why: {
    sourceArtists: string[]
    genres: string[]
    friendBoost: string[]
    /** Far-pool picks only (#205): the genre/tag the pick came from ("Outside your usual: <genre>"). */
    outsideUsual?: string
    /** Every source artist is one the user plays a lot (#242): "Because you play X". */
    played?: true
  }
  source: string
}

/** Listened-play cutoff for the Feed (#205: fixed for everyone; >5 plays never show). */
export const FEED_PLAY_THRESHOLD = 5

/**
 * When `undergroundMode` is on, any candidate whose Spotify `popularity` is
 * strictly greater than this value is hard-dropped from the pool. Shared with
 * the settings curve preview so the UI cliff tracks the engine filter.
 */
export const UNDERGROUND_MAX_POPULARITY = 50

export interface BuildResult {
  count: number
  /** Tier-1 rows that were already queued unseen and re-written (not in `count`). */
  requeued?: number
  /** Nothing came back because Last.fm or iTunes is down, not because nothing fits. */
  sourceDown?: boolean
  /** The build verdict's "keep": some lookups failed, so the queue with unrated cards waiting stayed as it was (no outage). */
  kept?: boolean
  /**
   * True when background work remains (the tier-2 + secondary confirm/write
   * pass); false only when the pipeline failed early (empty pool).
   */
  pending: boolean
  /**
   * The one background continuation. Callers invoke it inside `after()`. It
   * finishes the feed (tier-2 to target, then the secondary pool — only for
   * the returned run) and THEN persists every run's confirmed previews to
   * `artist_tracks_cache` (#162), including earlier soften runs'. The flush
   * runs even if the secondary pass throws; the error is rethrown after.
   * An abort `signal` ends the background tiers: nothing more is looked up or written once it fires (a write
   * already sent still lands), and the flush still runs. The promise settles after the writes stop.
   */
  finish: (signal?: AbortSignal) => Promise<void>
  /**
   * Set when the pipeline auto-softened filters to avoid an empty pool.
   * `undefined` on normal (non-softened) runs.
   */
  softenedFilters?: SoftenedFilters
  metrics: {
    primaryMs: number
    /** Wall-clock of the tier-1 (first-batch) confirm pass (ms). Equals time user waited for first paint. */
    previewMs: number
    /** Wall-clock of the tier-1 confirm pass — same value as previewMs, surfaced separately for gen-timing. */
    firstBatchMs: number
    misses: number
    /** Far-pool fetch wall-clock (ms), when Wander farther ran one. Overlaps the first hop. */
    farMs?: number
    /** Bleed-step start → far pool ready (ms); the bleed step overlaps it with the adjacent fetch. */
    farWaitMs?: number
    /** True when tier 1 gave up on the far pool after FAR_WAIT_BUDGET_MS (adjacent bleed only). */
    farTimedOut?: boolean
    /** Stage wall-clocks for gen-timing (ms). Stages overlap, so they don't sum to the total. */
    gatherMs?: number
    /** First hop (+ deep hop) of getSimilar. */
    similarMs?: number
    /** Exclusion load, from its (early) start until loaded. */
    exclusionsMs?: number
    /** Adjacent-bleed tag fetch + resolve, from its start (alongside primary) until done. */
    bleedMs?: number
    /** True when tier 1 gave up on the adjacent pool (wait budget shared with the far pool). */
    bleedTimedOut?: boolean
  }
}
