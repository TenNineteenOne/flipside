/**
 * A run's clock: from a route's maxDuration, the absolute deadlines one run of it lives by. A route asks for the
 * time that leaves a reserve (`by`), and whether that time has passed (`past`), so its budgets are reserves before
 * the end and never restate the end itself.
 *
 * Next reads `maxDuration` from the route's source as a literal (an expression is "unsupported" and fails the
 * build: next/dist/build/analysis/get-page-static-info.js), so every route still writes its own number.
 * run-clock.test.ts reads each route's literal and checks it against `MAX_DURATION_S`.
 */

/** Every route's `maxDuration` in seconds, as its route.ts writes it. */
export const MAX_DURATION_S = {
  "api/account": 120,
  "api/playlist/send": 180,
  "api/settings": 300,
  "api/history/accumulate": 300,
  "api/recommendations/generate": 300,
  "api/cron/weekly-feed": 300,
  "api/cron/weekly-playlist": 300,
  "api/cron/recommendations": 300,
  "api/cron/preview-warm": 300,
  "api/cron/mb-backfill": 300,
} as const

export type ClockedRoute = keyof typeof MAX_DURATION_S

/** How long an aborted Feed build gets to stop its lookups and writes (`FeedBuild.finish`). */
export const STOP_GRACE_MS = 10_000

/** The run of `route` that began at `started`. */
export function runClock(route: ClockedRoute, started = Date.now()) {
  const end = started + MAX_DURATION_S[route] * 1000
  return {
    /** The absolute time that leaves `reserveMs` of the run. */
    by: (reserveMs: number) => end - reserveMs,
    /** Whether less than `reserveMs` of the run is left: work that needs that much must not start. */
    past: (reserveMs: number) => Date.now() > end - reserveMs,
  }
}
