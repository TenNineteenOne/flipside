/**
 * The Last.fm adapter (#175 E1) for artists and tags. Its requests go through the one live call (`./live`: key,
 * base URL, gate, counter tick, timeout, error codes), shared with the history reader (`lib/history/lastfm.ts`).
 * It owns the per-endpoint URLs, timeouts and counters, what each endpoint's answer means, and the
 * `lastfm_cache` read-through (`./cache`).
 *
 * Callers (the Feed engine, the identity doorway, onboarding search,
 * history genre lookups) depend on `lastfm` (or a `createLastfm({...})` with fakes in
 * tests) and never build Last.fm URLs themselves.
 *
 * Every request is byte-identical to the pre-#175 fetchers (params, limits,
 * autocorrect, encoding, timeouts). Counters tick once per LIVE request, at
 * dispatch inside the gate; cache hits never reach the network or a counter.
 */
import {
  incLastfmGetInfo,
  incLastfmSearch,
  incLastfmSimilar,
  incLastfmTag,
} from "@/lib/metrics/api-call-counter"
import { cached, prefetchCacheRows, type CacheStore } from "./cache"
import { asArray, createLive, LASTFM_BASE, LastfmCallError, type LiveDeps } from "./live"
import { genreTagName } from "./tag-name"
import type { ArtistEnrichment, LastfmArtistCandidate, SimilarArtistRef } from "./types"

export type { ArtistEnrichment, LastfmArtistCandidate, SimilarArtistRef } from "./types"
export type { CacheStore } from "./cache"

// tag.gettopartists may fire TWO sequential calls (as-is, then a spaced retry
// on empty), so a high per-call ceiling stacks into a ~16s worst case. Valid
// responses return in <1s; 5s is ample headroom.
const TAG_TIMEOUT_MS = 5000
const SIMILAR_TIMEOUT_MS = 8000
const GETINFO_TIMEOUT_MS = 6000
const SEARCH_TIMEOUT_MS = 8000

const SEARCH_LIMIT = 10
const MAX_GENRES = 5

// ── Pure translation (Last.fm vocabulary → ours) ────────────────────────────

// Tags Last.fm returns that are not genres. Conservative — only obvious noise.
export const LASTFM_TAG_BLOCKLIST = new Set<string>([
  "seen live", "favorite", "favourite", "favorites", "favourites",
  "favorite artists", "favourite artists", "love at first listen",
  "awesome", "amazing", "beautiful", "check out", "albums i own",
  "female vocalists", "male vocalists", "female vocalist", "male vocalist",
  "spotify", "mp3", "bandcamp", "youtube",
  "my music", "my favorites", "good", "great", "best",
])
export const LASTFM_TAG_ERA_RE = /^(pre-)?\d{2,4}s$/

/**
 * Log-scale Last.fm listener counts into Spotify's 0-100 popularity range.
 * Calibration: 10K listeners ≈ 30, 1M ≈ 60, 100M ≈ 90.
 */
export function scaleListeners(listeners: number): number {
  if (listeners <= 0) return 0
  const scaled = Math.round((Math.log10(listeners + 1) - 2) * 15)
  return Math.min(100, Math.max(0, scaled))
}

export function filterGenreTags(raw: string[]): string[] {
  return raw
    .map((t) => t.toLowerCase().trim())
    .filter((t) => t.length > 0)
    .filter((t) => !LASTFM_TAG_BLOCKLIST.has(t))
    .filter((t) => !LASTFM_TAG_ERA_RE.test(t))
    .slice(0, MAX_GENRES)
}

interface RawLastfmArtist {
  name?: string
  mbid?: string
  listeners?: string
  image?: Array<{ "#text"?: string; size?: string }>
}

/** Pick the largest non-empty image URL Last.fm returned, or null. */
function pickImage(images?: Array<{ "#text"?: string; size?: string }>): string | null {
  if (!Array.isArray(images)) return null
  const bySize = (s: string) => images.find((i) => i.size === s)?.["#text"]
  const url =
    bySize("extralarge") ||
    bySize("large") ||
    bySize("medium") ||
    images.map((i) => i["#text"]).find((t) => t && t.length > 0)
  return url && url.length > 0 ? url : null
}

/**
 * Map a raw Last.fm artist.search JSON body to candidates. Tolerates the Last.fm
 * quirk where a single result is an object rather than an array, and missing
 * fields. Returns [] for a no-results / malformed body.
 */
export function mapSearchResponse(data: unknown): LastfmArtistCandidate[] {
  const raw = (data as { results?: { artistmatches?: { artist?: unknown } } })?.results?.artistmatches
    ?.artist
  const arr: RawLastfmArtist[] = Array.isArray(raw)
    ? (raw as RawLastfmArtist[])
    : raw
      ? [raw as RawLastfmArtist]
      : []
  return arr
    .filter((a): a is RawLastfmArtist => typeof a?.name === "string" && a.name.length > 0)
    .map((a) => ({
      name: a.name as string,
      mbid: typeof a.mbid === "string" && a.mbid.length > 0 ? a.mbid : null,
      listeners: Number.parseInt(a.listeners ?? "0", 10) || 0,
      imageUrl: pickImage(a.image),
    }))
}

// ── The adapter ─────────────────────────────────────────────────────────────

export interface Lastfm {
  /** True when an API key is configured (callers that feature-detect enrichment use this). */
  hasKey(): boolean
  /**
   * tag.gettopartists names, rank order, cached (7d; empties 12h). Tries the tag
   * as-is, then retries an empty hyphenated tag once under the genre's real name
   * ("dutch-black-metal" → "dutch black metal", "r-b" → "r&b"). Transient
   * failure with no stored answer THROWS (never cached), so callers can tell "down" from "none" (#352).
   */
  tagTopArtists(tag: string, limit?: number): Promise<string[]>
  /**
   * artist.getSimilar refs (name + match), cached 7d (empties not cached). [] for an artist Last.fm doesn't know
   * or a missing key. THROWS on a failed call with no stored answer, so callers can tell "down" from "none" (#349).
   */
  similarArtists(artistName: string): Promise<SimilarArtistRef[]>
  /**
   * artist.getInfo → genres + popularity, cached (7d; not-found 12h). null for
   * not-found or a missing key (no cache read). THROWS on a failed call with no stored answer (never cached), so a
   * caller that saves "not found" for a week can tell it from a failed call (#284).
   */
  artistInfo(name: string): Promise<ArtistEnrichment | null>
  /**
   * Read the cache rows for many getInfo / getSimilar names in one round trip,
   * so the per-name calls that follow skip their own cache SELECT. Best-effort,
   * never throws; no network call.
   */
  prefetch(kind: "getInfo" | "similar", names: string[]): Promise<void>
  /** artist.search candidates, cached (7d; empties 12h). Blank query → []. THROWS on a failed call with no stored answer, so callers can tell "down" from "no match". */
  searchArtists(query: string, limit?: number): Promise<LastfmArtistCandidate[]>
}

export interface LastfmDeps extends LiveDeps {
  /** Default: the Supabase `lastfm_cache` table. */
  cache?: CacheStore
}

export function createLastfm(deps: LastfmDeps = {}): Lastfm {
  const live = createLive(deps)
  const cache = deps.cache
  let keyMissingWarned = false

  /** Error 6 (no such artist/tag) is an answer, not a failure. */
  const notFound = (err: unknown) => err instanceof LastfmCallError && err.code === 6

  // Throws on transient failure (non-2xx / timeout / network) so the cache
  // layer can tell "genuinely empty" (negative-cacheable) from "failed".
  async function tagOnce(tag: string, limit: number): Promise<string[]> {
    const data = (await live.call(
      "tag.gettopartists",
      (key) => `${LASTFM_BASE}/?method=tag.gettopartists&tag=${encodeURIComponent(tag)}&api_key=${key}&format=json&limit=${limit}`,
      TAG_TIMEOUT_MS,
      incLastfmTag,
    )) as { topartists?: { artist?: { name: string } | Array<{ name: string }> } }
    // No `topartists` at all is a changed shape, not an empty tag: throwing keeps it out of the 12h empty cache (#284).
    if (!data.topartists || typeof data.topartists !== "object") throw new Error("lastfm tag.gettopartists unexpected shape")
    return asArray(data.topartists.artist).map((a) => a.name).filter(Boolean)
  }

  // Genre-tree tags are hyphenated slugs but Last.fm indexes tags as people
  // type them. As-is FIRST so canonical hyphenated tags (trip-hop, post-punk)
  // keep their better-curated results; an empty one is retried once under the
  // genre's real name ("r-b" → "r&b", "lo-fi-indie" → "lo-fi indie", #216),
  // or with spaces when that name is the slug itself ("samba-rock").
  async function tagWithRetry(tag: string, limit: number): Promise<string[]> {
    if (!live.hasKey()) return []
    const names = await tagOnce(tag, limit)
    if (names.length > 0 || !tag.includes("-")) return names
    const name = genreTagName(tag)
    // A failed retry throws: [] here would be cached as "no artists" for 12 h (#352: failed throws, empty is []).
    return tagOnce(name === tag ? tag.replace(/-/g, " ") : name, limit)
  }

  async function similarRaw(artistName: string): Promise<SimilarArtistRef[]> {
    if (!live.hasKey()) {
      if (!keyMissingWarned) {
        console.warn("[lfm] LASTFM_API_KEY not set")
        keyMissingWarned = true
      }
      return []
    }
    let data: { similarartists?: { artist: { name: string; match?: string | number } | Array<{ name: string; match?: string | number }> } }
    try {
      data = await live.call(
        "artist.getSimilar",
        (key) => `${LASTFM_BASE}/?method=artist.getSimilar&artist=${encodeURIComponent(artistName)}&api_key=${key}&format=json&limit=50`,
        SIMILAR_TIMEOUT_MS,
        incLastfmSimilar,
      )
    } catch (err) {
      // An artist Last.fm doesn't know: genuinely none. Anything else is a failed call (#349).
      if (notFound(err)) return []
      throw err
    }
    if (!data.similarartists || typeof data.similarartists !== "object") throw new Error("lastfm artist.getSimilar unexpected shape")

    return asArray(data.similarartists.artist)
      .map((a) => {
        const rawMatch = typeof a.match === "string" ? parseFloat(a.match) : a.match
        const match = typeof rawMatch === "number" && Number.isFinite(rawMatch) ? rawMatch : 0
        return { name: a.name, match }
      })
      .filter((a) => a.name)
  }

  // THROWS on transient failure (non-2xx, network, non-6 Last.fm error) so it
  // is never cached; null ONLY for a genuine not-found (error 6, whatever the HTTP status).
  async function infoRaw(name: string): Promise<ArtistEnrichment | null> {
    let data: { artist?: { stats?: { listeners?: string }; tags?: { tag?: { name?: string } | Array<{ name?: string }> } } }
    try {
      data = await live.call(
        "artist.getInfo",
        (key) => {
          const url = new URL(LASTFM_BASE)
          url.searchParams.set("method", "artist.getInfo")
          url.searchParams.set("artist", name)
          url.searchParams.set("autocorrect", "1")
          url.searchParams.set("api_key", key)
          url.searchParams.set("format", "json")
          return url.toString()
        },
        GETINFO_TIMEOUT_MS,
        incLastfmGetInfo,
      )
    } catch (err) {
      if (notFound(err)) return null // Genuine "artist not found" — negative-cacheable.
      throw err
    }
    // Last.fm answers a real "not found" with error 6 (#244). A body with neither is a changed shape: don't cache it as one.
    if (!data.artist) throw new Error("lastfm artist.getInfo unexpected shape")

    const listeners = parseInt(data.artist.stats?.listeners ?? "0", 10) || 0
    const rawTags = asArray(data.artist.tags?.tag).map((t) => t.name ?? "")
    return { genres: filterGenreTags(rawTags), popularity: scaleListeners(listeners) }
  }

  // Throws on transient failure so it isn't cached.
  async function searchRaw(query: string, limit: number): Promise<LastfmArtistCandidate[]> {
    if (!live.hasKey()) return []
    const data = await live.call(
      "artist.search",
      (key) => `${LASTFM_BASE}/?method=artist.search&artist=${encodeURIComponent(query)}&api_key=${key}&format=json&limit=${limit}`,
      SEARCH_TIMEOUT_MS,
      incLastfmSearch,
    )
    // A reply without the matches object is a changed shape, not "no artists" (an empty search carries it, #284).
    if (!(data as { results?: { artistmatches?: unknown } }).results?.artistmatches) throw new Error("lastfm artist.search unexpected shape")
    return mapSearchResponse(data)
  }

  return {
    hasKey: () => live.hasKey(),

    tagTopArtists: (tag, limit = 20) => cached("tag_top", `${tag}:${limit}`, () => tagWithRetry(tag, limit), cache),

    similarArtists: (artistName) => cached("similar", artistName, () => similarRaw(artistName), cache),

    artistInfo: async (name) => {
      if (!live.hasKey()) return null
      return cached("getInfo", name, () => infoRaw(name), cache)
    },

    prefetch: async (kind, names) => {
      if (!live.hasKey()) return // both read-throughs skip the cache without a key
      await prefetchCacheRows(kind, names, cache)
    },

    searchArtists: async (query, limit = SEARCH_LIMIT) => {
      const q = query.trim()
      if (q.length === 0) return []
      return cached("search", `${q}:${limit}`, () => searchRaw(q, limit), cache)
    },
  }
}

/** The production adapter (env key, global fetch, shared gate, Supabase cache). */
export const lastfm: Lastfm = createLastfm()
