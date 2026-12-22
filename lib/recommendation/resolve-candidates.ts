import type { Artist } from "@/lib/music-provider/types"
import { artistNameDbKey, stringSimilarity, type ArtistIdentity } from "@/lib/artist-identity"
import { mergeEnrichment } from "@/lib/artist-identity/lastfm-lookup"
import type { ArtistEnrichment } from "@/lib/lastfm"

/** Min Dice-coefficient name similarity to accept a fuzzy (non-exact) search result. */
const FUZZY_ACCEPT_THRESHOLD = 0.8

export interface ResolveDeps {
  /** The artist-identity doorway: unambiguous-name read + fill-only patch. */
  cache: Pick<ArtistIdentity, "batchRead" | "write">
  /**
   * Provider-agnostic name resolver. Returns the artist array on success, an
   * empty array on no-match or failure. Wired to Last.fm artist.getInfo
   * (#157); the adapter sets `.spotifyId` on each result (null for
   * Last.fm-resolved artists). Pacing is the adapter's own gate
   * (lib/lastfm/limit.ts), never the resolver's.
   */
  searchArtists: (name: string) => Promise<Artist[]>
  /**
   * Mint/resolve the canonical `artists.id` (uuid) for a resolved artist. The
   * caller wires this to the SAME `ArtistIdentity` as `cache` (`identity.ensure`),
   * which dedups on spotify_id when the artist carries one, else lands on the
   * stable by-name row (reusing the rows `batchRead` already read).
   * Returns the uuid, or null when minting failed (e.g. DB unavailable) — in
   * which case the resolver SKIPS caching that name rather than persist a
   * non-uuid `.id` as the identity.
   */
  mintArtist: (artist: Artist) => Promise<string | null>
  /**
   * Optional enrichment — called by name in parallel with `searchArtists`
   * and merged (fill-only) into the resolved Artist before the cache write,
   * for a search source that returns no `genres` / `popularity`. No live
   * caller passes it: generation's Last.fm getInfo search already carries
   * both. A null result is survivable.
   */
  enrichArtist?: (name: string) => Promise<ArtistEnrichment | null>
  /** Number of parallel miss-resolver workers. Default 4. */
  concurrency?: number
  /** Once `when` settles, more workers join, up to `to` in all (a pool held back while other resolves need the gate). */
  widen?: { to: number; when: Promise<unknown> }
  /**
   * Batch read-ahead for the misses' lookups (e.g. one lastfm_cache SELECT for
   * every getInfo key) before the workers start. Best-effort.
   */
  prefetch?: (names: string[]) => Promise<void>
  /** Once aborted, workers take no further names (a discarded soften run's pools). */
  signal?: AbortSignal
}

export interface ResolveResult {
  /** Resolved artists keyed by the original (unlowered) input name. */
  resolved: Map<string, Artist>
  cacheHits: number
  cacheMisses: number
  searchOk: number
  searchFail: number
}

/**
 * Resolve a list of artist names to Artist objects, cache-first (the
 * artist-identity doorway), then `deps.searchArtists` for the misses
 * (Last.fm getInfo in generation). A name the search cannot resolve is
 * skipped; the workers move straight on to the next one.
 *
 * Pure: no Supabase, no provider, no env access — all I/O is on `deps`.
 */
export async function resolveArtistsByName(
  names: string[],
  deps: ResolveDeps
): Promise<ResolveResult> {
  const result: ResolveResult = {
    resolved: new Map(),
    cacheHits: 0,
    cacheMisses: 0,
    searchOk: 0,
    searchFail: 0,
  }

  if (names.length === 0) return result

  const cached = await deps.cache.batchRead(names)

  const misses: string[] = []
  for (const name of names) {
    const hit = cached.get(artistNameDbKey(name))
    if (hit) {
      result.resolved.set(name, hit)
      result.cacheHits++
    } else {
      misses.push(name)
    }
  }
  result.cacheMisses = misses.length
  if (misses.length > 0 && deps.prefetch) await deps.prefetch(misses).catch(() => {})

  const queue = [...misses]
  const concurrency = Math.max(1, Math.min(deps.concurrency ?? 4, queue.length))

  async function runWorker() {
    while (queue.length > 0 && !deps.signal?.aborted) {
      const name = queue.shift()
      if (name === undefined) return

      // Fire enrichment in parallel with the search; it resolves (or fails
      // silently) in the background either way.
      const enrichmentPromise: Promise<ArtistEnrichment | null> = deps.enrichArtist
        ? deps.enrichArtist(name).catch(() => null)
        : Promise.resolve(null)

      let resolvedArtist: Artist | null = null
      // A failed lookup skips the name like a miss (nothing is written for it), but is logged as a failure (#352).
      const res = await deps.searchArtists(name).catch((err) => {
        console.error(`[resolve] search_fail name="${name}" err=${err instanceof Error ? err.message : err}`)
        return [] as Artist[]
      })
      if (res.length > 0) {
        // Plain toLowerCase, NOT artistNameKey: punctuation variants ("M.I.A." vs
        // "Mia") must go through the fuzzy guard below, not auto-accept (#175 F3).
        const lower = name.toLowerCase()
        const exact = res.find((a) => a.name.toLowerCase() === lower)
        if (exact) {
          // Exact lowercased-name match — accept unconditionally.
          resolvedArtist = exact
        } else {
          // No exact match: only accept the top result as a fuzzy fallback when
          // its name is similar enough. A weak fallback (the search returning an
          // unrelated artist for a misspelled / unknown name) would mint a
          // wrong identity and poison the cache, so we'd rather no-resolve.
          const candidate = res[0]
          if (stringSimilarity(name, candidate.name) >= FUZZY_ACCEPT_THRESHOLD) {
            resolvedArtist = candidate
          }
        }
      }

      if (resolvedArtist) {
        const enrichment = await enrichmentPromise
        resolvedArtist = mergeEnrichment(resolvedArtist, enrichment)

        // Mint the canonical uuid identity. Provider-agnostic: the search
        // adapter already set `.spotifyId` correctly (the Last.fm adapter sets
        // it to null; a Spotify adapter would set the real Spotify id), so we
        // ONLY assign the minted uuid to `.id` — we never derive `.spotifyId`
        // from `.id` here.
        const uuid = await deps.mintArtist(resolvedArtist)
        if (uuid) {
          // Fill-only write; it hands back the artist as the row holds it — an
          // ambiguous name that landed on a homonym's Spotify row carries that
          // row's spotify_id / popularity, not Last.fm's (#175 F-F).
          resolvedArtist = await deps.cache.write(name, { ...resolvedArtist, id: uuid })
          result.searchOk++
          result.resolved.set(name, resolvedArtist)
        } else {
          // Mint failed (e.g. DB unavailable). We must NEVER let a non-uuid id
          // leak downstream as the artist identity — recommendation_cache
          // keys on artists.id (a uuid FK), so a placeholder `.id`
          // would either violate the FK or poison dedup. Drop the name: skip
          // both the resolved map and the cache write, count as a fail.
          result.searchFail++
        }
      } else {
        // Avoid unhandled-rejection warnings on the enrichment promise.
        void enrichmentPromise.catch(() => {})
        result.searchFail++
      }
    }
  }

  const workers = Promise.all(Array.from({ length: concurrency }, runWorker))
  const { widen } = deps
  // Whichever comes first: a pool that already ran dry takes no more workers.
  const extra = widen
    ? Promise.race([widen.when.then(() => {}, () => {}), workers]).then(() =>
        Promise.all(Array.from({ length: Math.max(0, Math.min(widen.to - concurrency, queue.length)) }, runWorker)))
    : null
  await Promise.all([workers, extra])

  return result
}
