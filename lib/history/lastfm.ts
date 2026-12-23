/**
 * The Last.fm history adapter, beside the stats.fm one (`./statsfm`): a user's artists with real play counts.
 * Its requests go through the one live Last.fm call (`@/lib/lastfm/live`: key, gate, timeout, error codes) and count
 * as `user` calls.
 */
import { asArray, createLive, LASTFM_BASE, LastfmCallError, type LiveDeps } from "@/lib/lastfm/live"
import { incLastfmUser } from "@/lib/metrics/api-call-counter"
import { PAGE_SIZE, knownArtistPages } from "./pages"
import { RecentPlaysError, SourceError } from "./source-status"
import type { SourcePlays } from "./taste"

const TIMEOUT_MS = 8000

export type LastfmHistoryDeps = LiveDeps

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
  const live = createLive(deps)
  if (!live.hasKey()) throw new Error("Last.fm API key is not configured")
  const user = encodeURIComponent(username)
  const read = async (method: string, params: string) => {
    try {
      return (await live.call(
        method,
        (key) => `${LASTFM_BASE}/?method=${method}&${params}&user=${user}&api_key=${key}&format=json`,
        TIMEOUT_MS,
        incLastfmUser,
      )) as {
        topartists?: { artist: { name: string; playcount?: string } | Array<{ name: string; playcount?: string }> }
        recenttracks?: { track: { artist: { "#text": string } } | Array<{ artist: { "#text": string } }> }
      }
    } catch (err) {
      if (!(err instanceof LastfmCallError)) throw err
      // 6 = no such user; 17 = the user hides this from strangers.
      if (err.code === 6 || err.status === 404) throw new SourceError("not_found", err.detail ?? "Last.fm user not found")
      if (err.code === 17) throw new SourceError("private", err.detail ?? "Last.fm user is private")
      throw err
    }
  }
  const topSince = (period: string) => {
    const params = `period=${period}&limit=${PAGE_SIZE}`
    return read("user.getTopArtists", params).catch(() => read("user.getTopArtists", params)).catch(() => null)
  }
  const [top, recent, half, year] = await Promise.all([
    knownArtistPages(
      async (page) => asArray((await read("user.getTopArtists", `limit=${PAGE_SIZE}&page=${page + 1}`)).topartists?.artist),
      (a) => parseInt(a?.playcount ?? "", 10) || 1,
    ),
    read("user.getRecentTracks", "limit=200").catch(() => null),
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
