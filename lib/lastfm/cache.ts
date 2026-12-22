import { createServiceClient } from '@/lib/supabase/server'
import { inText } from '@/lib/supabase/in-text'
import type { ArtistEnrichment, SimilarArtistRef } from './types'

const TTL_MS = 7 * 24 * 60 * 60 * 1000
// Negative-cache TTL for genuinely-empty tag results. Short, so a tag that gains
// artists (or a one-off Last.fm hiccup that still returned a valid empty body)
// is rechecked within the day — but long enough that obscure leaf tags don't
// re-hit Last.fm on every generation. Transient *failures* (timeout / non-2xx) are never cached at all.
const NEG_TTL_MS = 12 * 60 * 60 * 1000
// The payload column is NOT NULL, so "not found" needs a value. It must be falsy: a
// rolled-back build reads any truthy payload as a real artist.
const NOT_FOUND = false

// Within-request memoization. Clears on every server cold start; the Supabase
// table is the durable layer. Guards against duplicate Last.fm fetches inside
// a single request (e.g. both adjacent and leftfield sampling "indie").
const tagInflight = new Map<string, Promise<string[]>>()
const similarInflight = new Map<string, Promise<SimilarArtistRef[]>>()
/** A getInfo lookup's outcome: `failed` set when the call failed (`value` is then an expired answer, if any). */
type EnrichOutcome = { value: ArtistEnrichment | null; failed?: { error: unknown } }
const enrichInflight = new Map<string, Promise<EnrichOutcome>>()
const searchInflight = new Map<string, Promise<unknown[]>>()

type Kind = 'tag_top' | 'similar' | 'getInfo' | 'search'

interface CacheRow {
  payload: unknown
  fetched_at: string
}

export interface CacheStore {
  read(kind: Kind, key: string): Promise<CacheRow | null>
  write(kind: Kind, key: string, payload: unknown): Promise<void>
  /** Many keys of one kind in one round trip (absent keys omitted). Optional: without it, prefetch is a no-op. */
  readMany?(kind: Kind, keys: string[]): Promise<Map<string, CacheRow>>
}

async function readCacheRow(kind: Kind, key: string): Promise<CacheRow | null> {
  try {
    const supabase = createServiceClient()
    const { data, error } = await supabase
      .from('lastfm_cache')
      .select('payload, fetched_at')
      .eq('kind', kind)
      .eq('key', key)
      .maybeSingle()
    if (error || !data) return null
    return data as CacheRow
  } catch {
    return null
  }
}

// Throws on a refused write; `writeBehind` logs it.
async function writeCacheRow(kind: Kind, key: string, payload: unknown): Promise<void> {
  const supabase = createServiceClient()
  const { error } = await supabase
    .from('lastfm_cache')
    .upsert(
      { kind, key, payload, fetched_at: new Date().toISOString() },
      { onConflict: 'kind,key' },
    )
  if (error) throw new Error(error.message)
}

/** PostgREST encodes the `in` list into the URL; names are short, but keep chunks modest. */
const READ_MANY_CHUNK = 100

async function readCacheRows(kind: Kind, keys: string[]): Promise<Map<string, CacheRow>> {
  const out = new Map<string, CacheRow>()
  const supabase = createServiceClient()
  for (let i = 0; i < keys.length; i += READ_MANY_CHUNK) {
    const { data, error } = await supabase
      .from('lastfm_cache')
      .select('key, payload, fetched_at')
      .eq('kind', kind)
      .filter('key', 'in', inText(keys.slice(i, i + READ_MANY_CHUNK)))
    if (error) throw new Error(error.message)
    for (const r of (data ?? []) as Array<CacheRow & { key: string }>) out.set(r.key, r)
  }
  return out
}

// Default durable store: the shared Supabase `lastfm_cache` table.
const supabaseStore: CacheStore = {
  read: readCacheRow,
  write: writeCacheRow,
  readMany: readCacheRows,
}

// Rows read ahead by `prefetchCacheRows`, per store: each is consumed by the
// next read of its key, and only within PREFETCH_TTL_MS (stale entries are
// swept on the next prefetch, so abandoned ones can't pile up).
const PREFETCH_TTL_MS = 60_000
const prefetched = new WeakMap<CacheStore, Map<string, { row: CacheRow | null; at: number }>>()

/**
 * Read many cache rows of one kind in ONE round trip ahead of the per-key
 * read-throughs (a resolve batch's getInfo misses, a build's seed similars).
 * Each later read of a prefetched key skips its own SELECT. Best-effort: a
 * failed prefetch leaves the per-key reads to run as before. `keys` are names;
 * they are lowercased like the read-throughs' cache keys.
 */
export async function prefetchCacheRows(
  kind: 'getInfo' | 'similar',
  keys: string[],
  store: CacheStore = supabaseStore,
): Promise<void> {
  if (!store.readMany) return
  let memo = prefetched.get(store)
  if (!memo) prefetched.set(store, (memo = new Map()))
  const now = Date.now()
  for (const [k, v] of memo) if (now - v.at >= PREFETCH_TTL_MS) memo.delete(k)
  const want = [...new Set(keys.map((k) => k.toLowerCase()))].filter((k) => !memo.has(`${kind}|${k}`))
  if (want.length < 2) return // one key: the read-through's own SELECT costs the same
  let rows: Map<string, CacheRow>
  try {
    rows = await store.readMany(kind, want)
  } catch {
    return
  }
  const at = Date.now()
  for (const k of want) memo.set(`${kind}|${k}`, { row: rows.get(k) ?? null, at })
}

/** The read-through's row: a fresh prefetched one (consumed), else the store's own read. */
function readRow(store: CacheStore, kind: Kind, key: string): Promise<CacheRow | null> {
  const memo = prefetched.get(store)
  const hit = memo?.get(`${kind}|${key}`)
  if (hit) {
    memo!.delete(`${kind}|${key}`)
    if (Date.now() - hit.at < PREFETCH_TTL_MS) return Promise.resolve(hit.row)
  }
  return store.read(kind, key)
}

/**
 * Fire-and-forget cache write: the caller already has the fresh payload, so
 * the request path never waits on the upsert. The write still completes (the
 * request keeps running); a failure is logged, never thrown.
 */
function writeBehind(store: CacheStore, kind: Kind, key: string, payload: unknown): void {
  store.write(kind, key, payload).catch((err) => {
    console.error(`[lfm-cache] write failed kind=${kind} err=${err instanceof Error ? err.message : err}`)
  })
}

function freshWithin(row: CacheRow, ttlMs: number): boolean {
  const age = Date.now() - new Date(row.fetched_at).getTime()
  return age < ttlMs
}

/**
 * Read-through cache for Last.fm tag.getTopArtists. 7-day TTL shared across
 * users. Returns the fetched names. On fetch failure the miss is NOT cached
 * (empty results would poison other users for a full week).
 */
export async function cachedTagArtistNames(
  tag: string,
  limit: number,
  fetchFn: (tag: string, limit: number) => Promise<string[]>,
  store: CacheStore = supabaseStore,
): Promise<string[]> {
  const cacheKey = `${tag.toLowerCase()}:${limit}`
  const inflight = tagInflight.get(cacheKey)
  if (inflight) return inflight

  const promise = (async () => {
    const row = await store.read('tag_top', cacheKey)
    if (row && Array.isArray(row.payload)) {
      // Empty (negative) entries expire on the short TTL; populated ones on the
      // full 7-day TTL.
      const ttl = row.payload.length === 0 ? NEG_TTL_MS : TTL_MS
      if (freshWithin(row, ttl)) return row.payload as string[]
    }
    let fresh: string[]
    try {
      fresh = await fetchFn(tag, limit)
    } catch (err) {
      // Transient failure (timeout / non-2xx / network). Do NOT cache — caching
      // an empty here would suppress a live tag for the negative TTL. An expired answer beats none, else the caller hears of it.
      if (Array.isArray(row?.payload)) return row.payload as string[]
      throw err
    }
    // Cache both hits and genuine empties (negative caching). Empties carry the
    // shorter TTL via the read path above.
    writeBehind(store, 'tag_top', cacheKey, fresh)
    return fresh
  })()

  tagInflight.set(cacheKey, promise)
  try {
    return await promise
  } finally {
    tagInflight.delete(cacheKey)
  }
}

/**
 * Read-through cache for Last.fm artist.getSimilar. 7-day TTL. Preserves the
 * `{ name, match }` shape callers rely on for tail-bias sorting.
 */
export async function cachedSimilarArtistNames(
  artistName: string,
  fetchFn: (artistName: string) => Promise<SimilarArtistRef[]>,
  store: CacheStore = supabaseStore,
): Promise<SimilarArtistRef[]> {
  const cacheKey = artistName.toLowerCase()
  const inflight = similarInflight.get(cacheKey)
  if (inflight) return inflight

  const promise = (async () => {
    const row = await readRow(store, 'similar', cacheKey)
    if (row && freshWithin(row, TTL_MS) && Array.isArray(row.payload)) {
      return row.payload as SimilarArtistRef[]
    }
    let fresh: SimilarArtistRef[]
    try {
      fresh = await fetchFn(artistName)
    } catch (err) {
      // A failed call is never cached: an expired answer beats none, else the caller hears of it (#349).
      if (Array.isArray(row?.payload)) return row.payload as SimilarArtistRef[]
      throw err
    }
    if (fresh.length > 0) writeBehind(store, 'similar', cacheKey, fresh)
    return fresh
  })()

  similarInflight.set(cacheKey, promise)
  try {
    return await promise
  } finally {
    similarInflight.delete(cacheKey)
  }
}

/**
 * Read-through cache for Last.fm artist.getInfo (enrichment). 7-day TTL for a
 * found artist; 12-hour negative TTL for a genuine "not found" (stored as the
 * NOT_FOUND marker). The fetchFn MUST throw on a TRANSIENT failure (non-2xx,
 * timeout, network, non-"not-found" Last.fm error) so it is never cached —
 * caching a transient blip would suppress a real artist for the negative TTL.
 * A genuine not-found is fetchFn -> null and IS negative-cached.
 */
export async function cachedArtistEnrichment(
  name: string,
  fetchFn: (name: string) => Promise<ArtistEnrichment | null>,
  store: CacheStore = supabaseStore,
  throwOnFailure = false,
): Promise<ArtistEnrichment | null> {
  const cacheKey = name.toLowerCase()
  // One shared lookup carries the true outcome; each caller applies its own policy to it (#284).
  let shared = enrichInflight.get(cacheKey)
  if (!shared) {
    const promise = (async (): Promise<EnrichOutcome> => {
      const row = await readRow(store, 'getInfo', cacheKey)
      let cached: ArtistEnrichment | null = null
      if (row) {
        const isNegative = row.payload === NOT_FOUND
        if (!isNegative) cached = row.payload as ArtistEnrichment
        if (freshWithin(row, isNegative ? NEG_TTL_MS : TTL_MS)) return { value: cached }
      }
      let fresh: ArtistEnrichment | null
      try {
        fresh = await fetchFn(name)
      } catch (error) {
        // Transient failure — do NOT cache (would poison a real artist). An expired answer beats none.
        return { value: cached, failed: { error } }
      }
      // Cache both a found artist and a genuine not-found (marker, short TTL).
      writeBehind(store, 'getInfo', cacheKey, fresh ?? NOT_FOUND)
      return { value: fresh }
    })()
    enrichInflight.set(cacheKey, promise)
    shared = promise
    void promise.finally(() => { if (enrichInflight.get(cacheKey) === promise) enrichInflight.delete(cacheKey) }).catch(() => {})
  }
  const { value, failed } = await shared
  if (failed && throwOnFailure && !value) throw failed.error
  return value
}

/**
 * Read-through cache for Last.fm artist.search results, ranked. 7-day TTL; empty
 * result negative-cached on the short TTL. fetchFn MUST throw on transient
 * failure (so it isn't cached). Generic over the element type: #154 caches full
 * artist candidates (name + mbid + image), while a names-only caller would
 * instantiate it with `string`. The negative-cache marker is an empty array.
 */
export async function cachedArtistSearch<T>(
  query: string,
  limit: number,
  fetchFn: (query: string, limit: number) => Promise<T[]>,
  store: CacheStore = supabaseStore,
): Promise<T[]> {
  const cacheKey = `${query.toLowerCase()}:${limit}`
  const inflight = searchInflight.get(cacheKey) as Promise<T[]> | undefined
  if (inflight) return inflight

  const promise = (async () => {
    const row = await store.read('search', cacheKey)
    if (row && Array.isArray(row.payload)) {
      const ttl = row.payload.length === 0 ? NEG_TTL_MS : TTL_MS
      if (freshWithin(row, ttl)) return row.payload as T[]
    }
    let fresh: T[]
    try {
      fresh = await fetchFn(query, limit)
    } catch (err) {
      // Transient failure (timeout / non-2xx / network). Do NOT cache — caching
      // an empty here would suppress a live search for the negative TTL. An expired answer beats none;
      // with none, the caller must hear about it rather than read [] as "no such artist" (#284).
      if (Array.isArray(row?.payload)) return row.payload as T[]
      throw err
    }
    writeBehind(store, 'search', cacheKey, fresh)
    return fresh
  })()

  searchInflight.set(cacheKey, promise)
  try {
    return await promise
  } finally {
    searchInflight.delete(cacheKey)
  }
}
