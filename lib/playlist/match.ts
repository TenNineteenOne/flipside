import type { SupabaseClient } from "@supabase/supabase-js"
import type { Track } from "@/lib/music-provider/types"
import { spotifyApi } from "@/lib/spotify/owner"

export interface Candidate {
  artistName: string
  track: Track
}

/** A preview with no exact Spotify match is searched again after this long. */
const RETRY_MISS_MS = 30 * 86_400_000
const SEARCH_WORKERS = 4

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

async function search(token: string, c: Candidate): Promise<string | null> {
  const clean = (s: string) => s.replace(/["\\]/g, " ").trim()
  const q = `track:"${clean(stripFeat(c.track.name))}" artist:"${clean(c.artistName)}"`
  const data = await spotifyApi<{ tracks?: { items?: (SearchTrack | null)[] } }>(
    token,
    "GET",
    `/search?${new URLSearchParams({ q, type: "track", limit: "10" })}`,
  )
  return pickMatch(c, (data.tracks?.items ?? []).filter((t) => t !== null))
}

/**
 * Spotify track ids for `candidates`, in order, without duplicates. Answers are
 * cached for every user. If Spotify fails part-way the error is thrown (a
 * partial list must not replace a full playlist), but what was found is
 * cached first, so the next try has less to do.
 */
export async function resolveTrackIds(supabase: SupabaseClient, token: string, candidates: Candidate[]): Promise<string[]> {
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

  const todo = [...new Map(candidates.filter((c) => !found.has(keyOf(c))).map((c) => [keyOf(c), c])).values()]
  const fresh: { source_key: string; spotify_track_id: string | null; checked_at: string }[] = []
  let failure: unknown
  await Promise.all(
    Array.from({ length: SEARCH_WORKERS }, async () => {
      for (let c = todo.shift(); c && !failure; c = todo.shift()) {
        try {
          const id = await search(token, c)
          found.set(keyOf(c), id)
          fresh.push({ source_key: keyOf(c), spotify_track_id: id, checked_at: new Date().toISOString() })
        } catch (err) {
          failure ??= err
        }
      }
    }),
  )
  if (fresh.length > 0) {
    const { error } = await supabase.from("spotify_track_matches").upsert(fresh, { onConflict: "source_key" })
    if (error) console.error(`[playlist] match cache write failed err="${error.message}"`)
  }
  if (failure) throw failure
  return [...new Set(candidates.map((c) => found.get(keyOf(c))).filter((id): id is string => !!id))]
}
