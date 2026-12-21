import { apiError } from "@/lib/errors"
import { withAuthedRoute } from "@/lib/api/with-authed-route"
import { createServiceClient } from "@/lib/supabase/server"
import { createWindowLimiter } from "@/lib/rate-limiter"
import { lastfm } from "@/lib/lastfm"
import { artistNameKey } from "@/lib/artist-identity"
import type { Artist } from "@/lib/music-provider/types"

// Per-user in-memory rate limit. A debounced UI already throttles typing; this
// is a per-instance speed bump against abuse. Last.fm calls additionally route
// through the shared limiter (#150), so this protects that budget too.
const isSearchRateLimited = createWindowLimiter({ max: 120, windowMs: 60_000 })

// Minimum query length enforced server-side (the client also gates this).
const MIN_QUERY_LEN = 2
// If the cache already returns at least this many hits, skip Last.fm entirely.
const CACHE_SUFFICIENT = 5
const RESULT_CAP = 10

// Escape %/_/\ so user input can't turn into a wildcard in ILIKE. PostgREST
// also rewrites EVERY `*` in a like/ilike value to `%` and has no escape for
// it (`\*` would arrive as `\%`, a literal percent sign), so `*` becomes `_`:
// a one-character wildcard that still matches a real `*` (e.g. "*NSYNC").
function escapeIlike(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_").replace(/\*/g, "_")
}

/**
 * Suggestion returned to the onboarding typeahead. Cache hits carry our
 * canonical artist uuid (resolve-free). Last.fm-only suggestions carry a
 * synthetic `lf:` id + mbid and `needsResolve: true` — the client resolves a
 * canonical uuid on selection (cache/MusicBrainz) before persisting a seed.
 */
interface OnboardingSuggestion {
  id: string
  name: string
  genres: string[]
  imageUrl: string | null
  popularity: number
  needsResolve?: boolean
  mbid?: string | null
}

async function searchCachedArtists(query: string, limit = RESULT_CAP): Promise<Artist[]> {
  try {
    const supabase = createServiceClient()
    const pattern = `${escapeIlike(query.toLowerCase())}%`
    const { data, error } = await supabase
      .from("artists")
      .select("id, spotify_id, name, genres, popularity, image_url")
      .ilike("name_lower", pattern)
      .limit(limit)
    if (error) {
      console.log(`[onboard-search] cache read-fail err="${error.message}"`)
      return []
    }
    return (data ?? []).map(
      (r): Artist => ({
        id: r.id as string,
        spotifyId: (r.spotify_id as string | null) ?? null,
        name: r.name as string,
        genres: (r.genres as string[] | null) ?? [],
        imageUrl: (r.image_url as string | null) ?? null,
        popularity: (r.popularity as number | null) ?? 0,
      }),
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.log(`[onboard-search] cache throw err="${msg}"`)
    return []
  }
}

function cacheToSuggestion(a: Artist): OnboardingSuggestion {
  return {
    id: a.id,
    name: a.name,
    genres: a.genres ?? [],
    imageUrl: a.imageUrl ?? null,
    popularity: a.popularity ?? 0,
    needsResolve: false,
  }
}

/**
 * Onboarding artist search — cache-first, Last.fm on miss, ZERO Spotify
 * client-credential calls (the #1 shared-key burner, removed in #156). The
 * cache covers popular artists with real Spotify ids; Last.fm fills the tail
 * (resolved to a real id on selection).
 */
export const GET = withAuthedRoute(async ({ userId, request }) => {
  if (isSearchRateLimited(userId)) {
    console.log(`[onboard-search] self-rate-limited userId=${userId}`)
    return apiError("Too many searches. Slow down for a moment.", 429)
  }

  const query = new URL(request.url).searchParams.get("q")
  if (query === null) {
    return apiError("Query parameter 'q' is required", 400)
  }
  if (query.length > 200) {
    return apiError("Query too long", 400)
  }

  const trimmed = query.trim()
  // Server-side minimum length: too-short queries return no suggestions (not an
  // error) so the typeahead simply waits for more input.
  if (trimmed.length < MIN_QUERY_LEN) {
    return Response.json({ artists: [] })
  }

  // 1. Cache-first (real Spotify ids, genres, images).
  const cached = await searchCachedArtists(trimmed)
  const suggestions: OnboardingSuggestion[] = cached.map(cacheToSuggestion)

  // 2. Supplement with Last.fm only when the cache is thin — keeps live Last.fm
  //    volume low and prefers our enriched cache rows.
  if (suggestions.length < CACHE_SUFFICIENT) {
    const seen = new Set(suggestions.map((s) => artistNameKey(s.name)))
    let candidates: Awaited<ReturnType<typeof lastfm.searchArtists>> = []
    try {
      candidates = await lastfm.searchArtists(trimmed)
    } catch (err) {
      // Last.fm failed: "no artists found" would blame the spelling (#284). Cached hits still show, flagged.
      console.log(`[onboard-search] lastfm-fail q="${trimmed}" err="${err instanceof Error ? err.message : err}"`)
      if (suggestions.length === 0) return apiError("Search is temporarily unavailable", 503)
      return Response.json({ artists: suggestions, degraded: true })
    }
    for (const c of candidates) {
      if (suggestions.length >= RESULT_CAP) break
      const norm = artistNameKey(c.name)
      if (seen.has(norm)) continue
      seen.add(norm)
      suggestions.push({
        id: `lf:${c.mbid ?? norm}`,
        name: c.name,
        genres: [],
        // Last.fm only serves its generic star placeholder for artists, and CSP img-src
        // blocks its CDN anyway (rendered as a broken image), so show the blank tile.
        imageUrl: null,
        popularity: 0,
        needsResolve: true,
        mbid: c.mbid,
      })
    }
  }

  console.log(
    `[onboard-search] q="${trimmed}" n=${suggestions.length} ` +
      `(cache=${cached.length} lastfm=${suggestions.length - cached.length})`,
  )
  return Response.json({ artists: suggestions })
})
