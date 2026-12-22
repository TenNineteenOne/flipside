/**
 * The Last.fm adapter (#175 E1) — the ONE module that talks to
 * ws.audioscrobbler.com. It owns the API key lookup, base URL, per-endpoint
 * timeouts, the shared rate/concurrency gate (`./limit`), the `lastfm_cache`
 * read-through (`./cache`) and the per-endpoint live-call counters.
 *
 * Callers (the Feed engine, the identity doorway, onboarding search,
 * history sync) depend on `lastfm` (or a `createLastfm({...})` with fakes in
 * tests) and never build Last.fm URLs themselves.
 *
 * Every request is byte-identical to the pre-#175 fetchers (params, limits,
 * autocorrect, encoding, timeouts). Counters tick once per LIVE request, at
 * dispatch inside the gate; cache hits never reach the network or a counter.
 */
import { PAGE_SIZE, knownArtistPages } from "@/lib/history/pages"
import { RecentPlaysError, SourceError } from "@/lib/history/source-status"
import type { LastfmLimiter as Limiter } from "./limit"
import {
  incLastfmGetInfo,
  incLastfmSearch,
  incLastfmSimilar,
  incLastfmTag,
  incLastfmUser,
} from "@/lib/metrics/api-call-counter"
import {
  cachedArtistEnrichment,
  cachedArtistSearch,
  cachedSimilarArtistNames,
  cachedTagArtistNames,
  prefetchCacheRows,
  type CacheStore,
} from "./cache"
import { runLastfm } from "./limit"
import { genreTagName } from "./tag-name"
import type { ArtistEnrichment, LastfmArtistCandidate, SimilarArtistRef } from "./types"

export type { ArtistEnrichment, LastfmArtistCandidate, SimilarArtistRef } from "./types"
export type { CacheStore } from "./cache"

const LASTFM_BASE = "https://ws.audioscrobbler.com/2.0"

// tag.gettopartists may fire TWO sequential calls (as-is, then a spaced retry
// on empty), so a high per-call ceiling stacks into a ~16s worst case. Valid
// responses return in <1s; 5s is ample headroom.
const TAG_TIMEOUT_MS = 5000
const SIMILAR_TIMEOUT_MS = 8000
const GETINFO_TIMEOUT_MS = 6000
const SEARCH_TIMEOUT_MS = 8000
const USER_TIMEOUT_MS = 8000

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

/** Last.fm sends a lone result as an object, not a one-element array. */
function asArray<T>(v: T | T[] | null | undefined): T[] {
  return Array.isArray(v) ? v : v ? [v] : []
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
   * failure → [] (not cached).
   */
  tagTopArtists(tag: string, limit?: number): Promise<string[]>
  /** artist.getSimilar refs (name + match), cached 7d (empties not cached). [] on any failure. */
  similarArtists(artistName: string): Promise<SimilarArtistRef[]>
  /**
   * artist.getInfo → genres + popularity, cached (7d; not-found 12h). null for
   * not-found, a transient failure (not cached) or a missing key (no cache read).
   * With `throwOnFailure`, a transient failure with no stored answer throws, so a caller that
   * saves "not found" for a week can tell it from a failed call.
   */
  artistInfo(name: string, opts?: { throwOnFailure?: boolean }): Promise<ArtistEnrichment | null>
  /**
   * Read the cache rows for many getInfo / getSimilar names in one round trip,
   * so the per-name calls that follow skip their own cache SELECT. Best-effort,
   * never throws; no network call.
   */
  prefetch(kind: "getInfo" | "similar", names: string[]): Promise<void>
  /** artist.search candidates, cached (7d; empties 12h). Blank query → []. THROWS on a failed call with no stored answer, so callers can tell "down" from "no match". */
  searchArtists(query: string, limit?: number): Promise<LastfmArtistCandidate[]>
  /**
   * Unique artists from user.getTopArtists (all time down to 5 plays; the top 500 of a year and of six months) + user.getRecentTracks (200),
   * each with a real play count: the all-time `playcount` from top artists, or
   * (for an artist outside that list) their plays in the past year or scrobbles among the recent tracks.
   * `year` and `recent` = plays in a year and in six months. Either of those two may fail, and so may the
   * recent tracks (a user can hide them).
   * Uncached. THROWS on missing key, non-2xx or a Last.fm error body (`SourceError` for an unknown or private user,
   * `RecentPlaysError` when the year and six-month lists both fail).
   */
  userArtistPlays(username: string): Promise<Array<{ name: string; plays: number; year?: number; recent?: number }>>
}

export interface LastfmDeps {
  /** Read at call time (tests stub the env). Default: process.env.LASTFM_API_KEY. */
  apiKey?: () => string | undefined
  /** Default: the global fetch, resolved at call time (so spies/stubs apply). */
  fetch?: typeof fetch
  /** Default: the process-wide Last.fm gate. */
  limiter?: Limiter
  /** Default: the Supabase `lastfm_cache` table. */
  cache?: CacheStore
}

export function createLastfm(deps: LastfmDeps = {}): Lastfm {
  const apiKey = deps.apiKey ?? (() => process.env.LASTFM_API_KEY)
  const doFetch: typeof fetch = deps.fetch ?? ((input, init) => fetch(input, init))
  const gate = deps.limiter ?? { run: runLastfm }
  const cache = deps.cache
  let keyMissingWarned = false
  let refusalWarned = false

  /** One live request: gated, counted at dispatch, with its endpoint's timeout. */
  function live(url: string, timeoutMs: number, count: () => void): Promise<Response> {
    return gate.run(async () => {
      count()
      const res = await doFetch(url, { signal: AbortSignal.timeout(timeoutMs) })
      // A bad or suspended key fails every call: say which, once per process (10 = invalid key, 26 = suspended, 29 = rate limit).
      if (res.status === 403 && !refusalWarned) {
        refusalWarned = true
        const body = (await res.clone().json().catch(() => null)) as { error?: number; message?: string } | null
        console.error(`[lfm] refused status=403 error=${body?.error ?? "?"} message="${body?.message ?? ""}"`)
      }
      return res
    })
  }

  // Throws on transient failure (non-2xx / timeout / network) so the cache
  // layer can tell "genuinely empty" (negative-cacheable) from "failed".
  async function tagOnce(tag: string, limit: number, key: string): Promise<string[]> {
    const url =
      `${LASTFM_BASE}/?method=tag.gettopartists` +
      `&tag=${encodeURIComponent(tag)}&api_key=${key}&format=json&limit=${limit}`
    const res = await live(url, TAG_TIMEOUT_MS, incLastfmTag)
    if (!res.ok) throw new Error(`lastfm tag.gettopartists ${res.status}`)
    const data = await res.json()
    // An error body arrives with HTTP 200; throwing keeps it out of the 12h empty cache.
    if (data?.error) throw new Error(`lastfm tag.gettopartists error ${data.error}`)
    // No `topartists` at all is a changed shape, not an empty tag: throwing keeps it out of the 12h empty cache (#284).
    if (!data?.topartists || typeof data.topartists !== "object") throw new Error("lastfm tag.gettopartists unexpected shape")
    return asArray<{ name: string }>(data.topartists.artist).map((a) => a.name).filter(Boolean)
  }

  // Genre-tree tags are hyphenated slugs but Last.fm indexes tags as people
  // type them. As-is FIRST so canonical hyphenated tags (trip-hop, post-punk)
  // keep their better-curated results; an empty one is retried once under the
  // genre's real name ("r-b" → "r&b", "lo-fi-indie" → "lo-fi indie", #216),
  // or with spaces when that name is the slug itself ("samba-rock").
  async function tagWithRetry(tag: string, limit: number): Promise<string[]> {
    const key = apiKey()
    if (!key) return []
    const names = await tagOnce(tag, limit, key)
    if (names.length > 0 || !tag.includes("-")) return names
    const name = genreTagName(tag)
    try {
      return await tagOnce(name === tag ? tag.replace(/-/g, " ") : name, limit, key)
    } catch {
      return names // primary spelling was genuinely empty; don't let a retry blip mask that
    }
  }

  async function similarRaw(artistName: string): Promise<SimilarArtistRef[]> {
    const key = apiKey()
    if (!key) {
      if (!keyMissingWarned) {
        console.warn("[lfm] LASTFM_API_KEY not set")
        keyMissingWarned = true
      }
      return []
    }
    try {
      const url =
        `${LASTFM_BASE}/?method=artist.getSimilar` +
        `&artist=${encodeURIComponent(artistName)}` +
        `&api_key=${key}` +
        `&format=json` +
        `&limit=50`
      const res = await live(url, SIMILAR_TIMEOUT_MS, incLastfmSimilar)
      if (!res.ok) { console.log(`[lfm] ${res.status} artist="${artistName}"`); return [] }

      const data = (await res.json()) as {
        similarartists?: { artist: { name: string; match?: string | number } | Array<{ name: string; match?: string | number }> }
        error?: number
      }
      if (data.error) { console.log(`[lfm] error=${data.error} artist="${artistName}"`); return [] }

      return asArray(data.similarartists?.artist)
        .map((a) => {
          const rawMatch = typeof a.match === "string" ? parseFloat(a.match) : a.match
          const match = typeof rawMatch === "number" && Number.isFinite(rawMatch) ? rawMatch : 0
          return { name: a.name, match }
        })
        .filter((a) => a.name)
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        console.error(`[lfm] getSimilarArtistNames timed out after 8s artist="${artistName}"`)
      } else {
        console.log(`[lfm] fail artist="${artistName}" err=${err instanceof Error ? err.message : err}`)
      }
      return []
    }
  }

  // THROWS on transient failure (non-2xx, network, non-6 Last.fm error) so it
  // is never cached; null ONLY for a genuine not-found (error 6 / no artist).
  async function infoRaw(name: string, key: string): Promise<ArtistEnrichment | null> {
    const url = new URL(LASTFM_BASE)
    url.searchParams.set("method", "artist.getInfo")
    url.searchParams.set("artist", name)
    url.searchParams.set("autocorrect", "1")
    url.searchParams.set("api_key", key)
    url.searchParams.set("format", "json")

    const res = await live(url.toString(), GETINFO_TIMEOUT_MS, incLastfmGetInfo)
    // Error 6 is a definitive "not found" whatever the HTTP status (Last.fm has sent it with a 404).
    const data = (await res.json().catch(() => null)) as {
      artist?: {
        stats?: { listeners?: string }
        tags?: { tag?: { name?: string } | Array<{ name?: string }> }
      }
      error?: number
    } | null
    if (data?.error === 6) return null // Genuine "artist not found" — negative-cacheable.
    if (!res.ok) throw new Error(`lastfm getInfo ${res.status}`)
    if (!data) throw new Error("lastfm getInfo unreadable body")
    if (data.error) throw new Error(`lastfm getInfo error ${data.error}`) // Transient/service error — do not cache.
    // Last.fm answers a real "not found" with error 6 (#244). A body with neither is a changed shape: don't cache it as one.
    if (!data.artist) throw new Error("lastfm getInfo unexpected shape")

    const listeners = parseInt(data.artist.stats?.listeners ?? "0", 10) || 0
    const rawTags = asArray(data.artist.tags?.tag).map((t) => t.name ?? "")
    return { genres: filterGenreTags(rawTags), popularity: scaleListeners(listeners) }
  }

  // Throws on transient failure so it isn't cached.
  async function searchRaw(query: string, limit: number): Promise<LastfmArtistCandidate[]> {
    const key = apiKey()
    if (!key) return []
    const url =
      `${LASTFM_BASE}/?method=artist.search&artist=${encodeURIComponent(query)}` +
      `&api_key=${key}&format=json&limit=${limit}`
    const res = await live(url, SEARCH_TIMEOUT_MS, incLastfmSearch)
    if (!res.ok) throw new Error(`lastfm artist.search ${res.status}`)
    const data = (await res.json()) as { error?: number }
    if (data.error) throw new Error(`lastfm artist.search error ${data.error}`)
    // A reply without the matches object is a changed shape, not "no artists" (an empty search carries it, #284).
    if (!(data as { results?: { artistmatches?: unknown } }).results?.artistmatches) throw new Error("lastfm artist.search unexpected shape")
    return mapSearchResponse(data)
  }

  return {
    hasKey: () => !!apiKey(),

    tagTopArtists: (tag, limit = 20) => cachedTagArtistNames(tag, limit, tagWithRetry, cache),

    similarArtists: (artistName) => cachedSimilarArtistNames(artistName, similarRaw, cache),

    artistInfo: async (name, opts) => {
      const key = apiKey()
      if (!key) return null
      return cachedArtistEnrichment(name, () => infoRaw(name, key), cache, opts?.throwOnFailure)
    },

    prefetch: async (kind, names) => {
      if (!apiKey()) return // both read-throughs skip the cache without a key
      await prefetchCacheRows(kind, names, cache)
    },

    searchArtists: async (query, limit = SEARCH_LIMIT) => {
      const q = query.trim()
      if (q.length === 0) return []
      return cachedArtistSearch<LastfmArtistCandidate>(q, limit, searchRaw, cache)
    },

    userArtistPlays: async (username) => {
      const key = apiKey()
      if (!key) throw new Error("Last.fm API key is not configured")
      const base = "https://ws.audioscrobbler.com/2.0/"
      const user = encodeURIComponent(username)
      const read = async (query: string) => {
        const res = await live(`${base}?${query}&user=${user}&api_key=${key}&format=json`, USER_TIMEOUT_MS, incLastfmUser)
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
    },
  }
}

/** The production adapter (env key, global fetch, shared gate, Supabase cache). */
export const lastfm: Lastfm = createLastfm()
