/**
 * The Last.fm history adapter, beside the stats.fm one (`./statsfm`): a user's artists with real play counts.
 * Its requests go through the shared Last.fm gate (`@/lib/lastfm/limit`) and count as `user` calls.
 */
import type { LastfmLimiter as Limiter } from "@/lib/lastfm/limit"
import { runLastfm } from "@/lib/lastfm/limit"
import { incLastfmUser } from "@/lib/metrics/api-call-counter"
import { PAGE_SIZE, knownArtistPages } from "./pages"
import { RecentPlaysError, SourceError } from "./source-status"
import type { SourcePlays } from "./taste"

const BASE = "https://ws.audioscrobbler.com/2.0/"
const TIMEOUT_MS = 8000

export interface LastfmHistoryDeps {
  /** Default: process.env.LASTFM_API_KEY, read at call time. */
  apiKey?: () => string | undefined
  /** Default: the global fetch, resolved at call time. */
  fetch?: typeof fetch
  /** Default: the process-wide Last.fm gate. */
  limiter?: Limiter
}

/** Last.fm sends a lone result as an object, not a one-element array. */
function asArray<T>(v: T | T[] | null | undefined): T[] {
  return Array.isArray(v) ? v : v ? [v] : []
}

/**
 * Unique artists from user.getTopArtists (all time down to 5 plays; the top 500 of a year and of six months) + user.getRecentTracks (200),
 * each with a real play count: the all-time `playcount` from top artists, or
 * (for an artist outside that list) their plays in the past year or scrobbles among the recent tracks.
 * `year` and `recent` = plays in a year and in six months. Either of those two may fail, and so may the
 * recent tracks (a user can hide them).
 * Uncached. THROWS on missing key, non-2xx or a Last.fm error body (`SourceError` for an unknown or private user,
 * `RecentPlaysError` when the year and six-month lists both fail).
 */
export async function fetchLastfmPlays(username: string, deps: LastfmHistoryDeps = {}): Promise<SourcePlays[]> {
  const key = (deps.apiKey ?? (() => process.env.LASTFM_API_KEY))()
  if (!key) throw new Error("Last.fm API key is not configured")
  const doFetch: typeof fetch = deps.fetch ?? ((input, init) => fetch(input, init))
  const gate = deps.limiter ?? { run: runLastfm }
  const user = encodeURIComponent(username)
  const read = async (query: string) => {
    const res = await gate.run(() => {
      incLastfmUser()
      return doFetch(`${BASE}?${query}&user=${user}&api_key=${key}&format=json`, { signal: AbortSignal.timeout(TIMEOUT_MS) })
    })
    // A 200 that isn't JSON (an HTML page, a cut-off body) is a failure, not an empty history.
    const body = (await res.json().catch((err) => { if (res.ok) throw err; return {} })) as {
      topartists?: { artist: { name: string; playcount?: string } | Array<{ name: string; playcount?: string }> }
      recenttracks?: { track: { artist: { "#text": string } } | Array<{ artist: { "#text": string } }> }
      error?: number
      message?: string
    }
    // 6 = no such user; 17 = the user hides this from strangers.
    if (body.error === 6 || res.status === 404) throw new SourceError("not_found", body.message ?? "Last.fm user not found")
    if (body.error === 17) throw new SourceError("private", body.message ?? "Last.fm user is private")
    if (!res.ok || body.error) throw new Error(`Last.fm user read failed (HTTP ${res.status}) ${body.message ?? ""}`.trim())
    return body
  }
  const topSince = (period: string) => {
    const query = `method=user.getTopArtists&period=${period}&limit=${PAGE_SIZE}`
    return read(query).catch(() => read(query)).catch(() => null)
  }
  const [top, recent, half, year] = await Promise.all([
    knownArtistPages(
      async (page) => asArray((await read(`method=user.getTopArtists&limit=${PAGE_SIZE}&page=${page + 1}`)).topartists?.artist),
      (a) => parseInt(a?.playcount ?? "", 10) || 1,
    ),
    read("method=user.getRecentTracks&limit=200").catch(() => null),
    topSince("6month"),
    topSince("12month"),
  ])

  const trimmed = (name: unknown) => (typeof name === "string" ? name.trim() : "")
  // Trimmed: "Radiohead " would otherwise mint a second artists row beside "Radiohead".
  const recentPlays = new Map<string, number>()
  for (const t of asArray(recent?.recenttracks?.track)) {
    const name = trimmed(t?.artist?.["#text"])
    if (name) recentPlays.set(name, (recentPlays.get(name) ?? 0) + 1)
  }
  const plays = new Map<string, number>()
  for (const a of top) {
    const name = trimmed(a?.name)
    // A missing/garbled playcount still means "seen at least once".
    if (name) plays.set(name, Math.max(plays.get(name) ?? 0, parseInt(a.playcount ?? "", 10) || 1))
  }
  const countsOf = (body: typeof half) => {
    const counts = new Map<string, number>()
    for (const a of asArray(body?.topartists?.artist)) {
      const name = trimmed(a?.name)
      if (name) counts.set(name, Math.max(counts.get(name) ?? 0, parseInt(a.playcount ?? "", 10) || 1))
    }
    return counts
  }
  const halfYear = countsOf(half)
  const wholeYear = countsOf(year)
  for (const m of [recentPlays, halfYear, wholeYear]) for (const [name, n] of m) plays.set(name, Math.max(plays.get(name) ?? 0, n))
  // An empty six months says nothing about the months before them.
  if (!year && halfYear.size === 0) throw new RecentPlaysError([...plays].map(([name, n]) => ({ name, plays: n })))
  return [...plays].map(([name, n]) => ({
    name,
    plays: n,
    ...(wholeYear.has(name) ? { year: wholeYear.get(name) } : {}),
    ...(halfYear.has(name) ? { recent: halfYear.get(name) } : {}),
  }))
}
