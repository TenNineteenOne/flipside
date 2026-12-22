import type { SupabaseClient } from "@supabase/supabase-js"
import type { Track } from "@/lib/music-provider/types"
import { spotifyApi } from "@/lib/spotify/owner"

export interface Candidate {
  artistName: string
  track: Track
}

/** A preview with no exact Spotify match is searched again after this long. */
const RETRY_MISS_MS = 30 * 86_400_000
/** Searches go one at a time with this gap: Spotify limits bursts. */
const SEARCH_GAP_MS = 150
/** Give up after this long, so what was found is saved before the server stops the request (180 s, up to 100 of them spent waiting). */
export const MAX_SEARCH_MS = 45_000

const stripFeat = (s: string) =>
  s.replace(/\s*[([](?:feat|ft|featuring|with)\b[^)\]]*[)\]]/gi, "").replace(/\s+(?:feat\.|ft\.|featuring\s).*$/i, "")

/** Case, accents, punctuation and "feat." credits folded away. "Live", "Remix" and the like stay, so versions don't mix. */
export function normalizeName(s: string): string {
  const folded = stripFeat(s)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
  return folded || s.toLowerCase().trim() // all-symbol names ("!!!") compare as written
}

interface SearchTrack {
  id: string
  name: string
  artists: { name: string }[]
}

/** The first result by exactly this artist with exactly this title; never just "the top hit". */
export function pickMatch({ artistName, track }: Candidate, results: SearchTrack[]): string | null {
  const title = normalizeName(track.name)
  const artist = normalizeName(artistName)
  return results.find((r) => normalizeName(r.name) === title && r.artists.some((a) => normalizeName(a.name) === artist))?.id ?? null
}

/** The artist's songs on Spotify (its own first 10), or the hits for one title by them. */
async function search(token: string, artistName: string, until: number, title?: string): Promise<SearchTrack[]> {
  const clean = (s: string) => s.replace(/["\\]/g, " ").trim()
  const q = `${title === undefined ? "" : `track:"${clean(stripFeat(title))}" `}artist:"${clean(artistName)}"`
  const data = await spotifyApi<{ tracks?: { items?: (SearchTrack | null)[] } }>(
    token,
    "GET",
    `/search?${new URLSearchParams({ q, type: "track", limit: "10" })}`,
    undefined,
    until,
  )
  return (data.tracks?.items ?? []).filter((t) => t !== null)
}

/**
 * The Spotify track id of each candidate, in the same order (null: not found), and how many
 * searches that took. One search per artist first, which often finds all three songs; then one
 * per song it missed. Answers are cached for every user. If Spotify fails part-way the error is thrown (a
 * partial list must not replace a full playlist), but what was found is
 * cached first, so the next try has less to do.
 */
export async function resolveTrackIds(supabase: SupabaseClient, token: string, candidates: Candidate[]): Promise<{ ids: (string | null)[]; searches: number }> {
  const keyOf = (c: Candidate) => `${c.track.source}:${c.track.id}`
  const found = new Map<string, string | null>()
  for (const c of candidates) if (c.track.spotifyTrackId) found.set(keyOf(c), c.track.spotifyTrackId)

  const { data: cached, error: readErr } = await supabase
    .from("spotify_track_matches")
    .select("source_key, spotify_track_id, checked_at")
    .in("source_key", candidates.map(keyOf))
  if (readErr) console.error(`[playlist] match cache read failed err="${readErr.message}"`)
  for (const m of cached ?? []) {
    if (m.spotify_track_id || Date.parse(m.checked_at) > Date.now() - RETRY_MISS_MS) found.set(m.source_key, m.spotify_track_id)
  }

  const todo = new Map<string, Map<string, Candidate>>() // by artist, then song, each song once
  for (const c of candidates) {
    if (found.has(keyOf(c))) continue
    todo.set(c.artistName, (todo.get(c.artistName) ?? new Map()).set(keyOf(c), c))
  }
  const fresh: { source_key: string; spotify_track_id: string | null; checked_at: string }[] = []
  const settle = (c: Candidate, id: string | null) => {
    found.set(keyOf(c), id)
    fresh.push({ source_key: keyOf(c), spotify_track_id: id, checked_at: new Date().toISOString() })
  }
  let searches = 0
  const deadline = Date.now() + MAX_SEARCH_MS
  const paced = async (artistName: string, title?: string) => {
    if (Date.now() > deadline) throw new Error(`searching took too long, ${searches} done`)
    if (searches++ > 0) await new Promise((r) => setTimeout(r, SEARCH_GAP_MS))
    return search(token, artistName, deadline, title)
  }
  let failure: unknown
  try {
    for (const [artistName, songs] of todo) {
      const byArtist = songs.size > 1 ? await paced(artistName) : []
      for (const c of songs.values()) {
        const hit = pickMatch(c, byArtist)
        settle(c, hit ?? pickMatch(c, await paced(artistName, c.track.name)))
      }
    }
  } catch (err) {
    failure = err
  }
  if (fresh.length > 0) {
    const { error } = await supabase.from("spotify_track_matches").upsert(fresh, { onConflict: "source_key" })
    if (error) console.error(`[playlist] match cache write failed err="${error.message}"`)
  }
  if (failure) throw failure
  return { ids: candidates.map((c) => found.get(keyOf(c)) ?? null), searches }
}
