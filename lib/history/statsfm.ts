import { PAGE_SIZE, knownArtistPages } from "@/lib/history/pages"
import { incStatsfm } from "@/lib/metrics/api-call-counter"
import { createOutbound, type Gate, type OutboundOptions } from "@/lib/outbound-call"
import { RecentPlaysError, SourceError } from "@/lib/history/source-status"
import type { SourcePlays } from "@/lib/history/taste"

interface TopArtists {
  items?: Array<{
    /** Null on every item and range for some accounts without imported history (seen 2026-12-22). */
    streams?: number | null
    artist?: { name?: string; genres?: string[] }
  }>
}

const TIMEOUT_MS = 8000
/**
 * A later lifetime page still queued in the gate this long after the pull began is dropped, so a crowded gate costs
 * pages, not the answer (connecting waits 8 s for the pull, pull.ts PULL_WAIT_MS). Only time QUEUED counts: a sent
 * request keeps its own timeout, and page 0 and the two windows are never dropped.
 */
const QUEUE_BUDGET_MS = 6000
const YEAR_MS = 365 * 86_400_000

/**
 * stats.fm publishes no rate limit. One pull fires at most 6 requests at once (a batch of 4 lifetime pages beside the
 * two windows' second tries) and about 25 in all (21 pages + 4). Sized so three pulls at once never wait (18 in
 * flight, 75 within the 80 burst): a wait would eat knownArtistPages' 4 s and the pull's 8 s budget, so a fourth pull within about 16 s reads
 * fewer pages (QUEUE_BUDGET_MS). A runaway loop is still held to 5 a second. No breaker: a pull already answers a failed read.
 */
export const STATSFM_GATE = { maxConcurrency: 18, bucket: { capacity: 80, ratePerSec: 5 } } satisfies OutboundOptions
const statsfmGate = createOutbound({ ...STATSFM_GATE, count: incStatsfm })

export interface StatsFmDeps {
  /** Default: the global fetch, resolved at call time. */
  fetch?: typeof fetch
  /** Default: the process-wide stats.fm gate (counts each request). */
  limiter?: Gate
}

/** The gate's answer, or `deadline`'s reason if it passes while the call is still queued. Once sent, a call runs on. */
function leaveQueueAt<T>(deadline: AbortSignal, gate: Gate, fn: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (deadline.aborted) return reject(deadline.reason)
    const stop = () => reject(deadline.reason)
    deadline.addEventListener("abort", stop, { once: true })
    gate.run(() => (deadline.removeEventListener("abort", stop), fn()), { signal: deadline }).then(resolve, reject)
  })
}

/** Most played first: without `orderBy` stats.fm sorts by listening time. `range=lifetime`, `range=months` (about the last six), or `after=<ms>`. */
async function topArtists(deps: StatsFmDeps, username: string, window: string, page = 0, queuedUntil?: AbortSignal): Promise<NonNullable<TopArtists["items"]>> {
  const doFetch: typeof fetch = deps.fetch ?? ((input, init) => fetch(input, init))
  const gate = deps.limiter ?? statsfmGate
  const call = () => doFetch(
    `https://api.stats.fm/api/v1/users/${encodeURIComponent(username)}/top/artists?${window}&limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}&orderBy=COUNT`,
    { signal: AbortSignal.timeout(TIMEOUT_MS) },
  )
  const res = await (queuedUntil ? leaveQueueAt(queuedUntil, gate, call) : gate.run(call))
  if (res.status === 404) throw new SourceError("not_found", "stats.fm user not found")
  if (res.status === 401 || res.status === 403) throw new SourceError("private", `stats.fm HTTP ${res.status}`)
  if (!res.ok) throw new Error(`Failed to fetch stats.fm top artists (HTTP ${res.status})`)
  const { items } = (await res.json()) as TopArtists
  if (!Array.isArray(items)) throw new Error("stats.fm answered without a list")
  return items
}

/**
 * The user's artists with lifetime, past-year and recent plays. Matched by name, not by the Spotify ids stats.fm
 * also sends: our artists are keyed by name, and an id would add a second row for each one (#168).
 */
export async function fetchStatsFmPlays(username: string, deps: StatsFmDeps = {}): Promise<SourcePlays[]> {
  const queued = new AbortController()
  const timer = setTimeout(() => queued.abort(new Error("stats.fm page still queued")), QUEUE_BUDGET_MS)
  const twice = (window: string) => topArtists(deps, username, window).catch(() => topArtists(deps, username, window)).catch(() => null)
  const [lifetime, year, months] = await Promise.all([
    knownArtistPages((page) => topArtists(deps, username, "range=lifetime", page, page > 0 ? queued.signal : undefined), (item) => item?.streams ?? 0),
    // Either of these two is enough to tell what they play now.
    twice(`after=${Date.now() - YEAR_MS}`),
    twice("range=months"),
  ]).finally(() => clearTimeout(timer))
  const byName = new Map<string, SourcePlays>()
  const note = (items: typeof lifetime, key: "plays" | "year" | "recent") => {
    for (const item of items) {
      const { artist, streams } = item ?? {}
      const name = typeof artist?.name === "string" ? artist.name.trim() : ""
      if (!name) continue
      const entry = byName.get(name) ?? { name, genres: artist?.genres ?? [] }
      if (typeof streams === "number" && streams > 0) entry[key] = Math.max(entry[key] ?? 0, Math.floor(streams))
      byName.set(name, entry)
    }
  }
  note(lifetime, "plays")
  note(year ?? [], "year")
  note(months ?? [], "recent")
  // Someone past the end of the lifetime list can still be a current favourite.
  const all = [...byName.values()].map((a) => {
    const now = Math.max(a.year ?? 0, a.recent ?? 0)
    return a.plays === undefined && now > 0 ? { ...a, plays: now } : a
  })
  // An empty six months says nothing about the months before them.
  if (!year && !months?.length) throw new RecentPlaysError(all)
  return all
}
