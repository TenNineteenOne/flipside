import { createServiceClient } from '@/lib/supabase/server'
import { readIn } from '@/lib/supabase/list-read'
import type { ArtistEnrichment, LastfmArtistCandidate, SimilarArtistRef } from './types'

const TTL_MS = 7 * 24 * 60 * 60 * 1000
// Negative-cache TTL for genuinely-empty tag results. Short, so a tag that gains
// artists (or a one-off Last.fm hiccup that still returned a valid empty body)
// is rechecked within the day — but long enough that obscure leaf tags don't
// re-hit Last.fm on every generation. Transient *failures* (timeout / non-2xx) are never cached at all.
const NEG_TTL_MS = 12 * 60 * 60 * 1000
// The payload column is NOT NULL, so "not found" needs a value. It must be falsy: a
// rolled-back build reads any truthy payload as a real artist.
const NOT_FOUND = false

// How long a row is kept. Past TTL_MS it is the fallback for a Last.fm outage, and a use while Last.fm is up
// rewrites it, except `similar`, which keeps the old row when the fresh answer is empty. So a row this old has
// not been asked for in months, or is a `similar` list Last.fm now answers with nothing.
const KEEP_MS = 90 * 24 * 60 * 60 * 1000
const PRUNE_BATCH = 1000
// shortcut: at most 50 000 rows a night (a backlog drains over several); raise it if the log shows that every night.
const PRUNE_BATCHES = 50

type Kind = 'tag_top' | 'similar' | 'getInfo' | 'search'

/** What each kind answers. `null` is getInfo's "not found". */
export interface Answers {
  tag_top: string[]
  similar: SimilarArtistRef[]
  getInfo: ArtistEnrichment | null
  search: LastfmArtistCandidate[]
}

/** What a kind decides for itself: how a stored payload reads back, and what an empty answer is. */
interface Policy<T> {
  /** A stored payload as an answer; undefined when it is unreadable (treated as no row). */
  decode(payload: unknown): T | undefined
  /** An empty answer keeps 12 h instead of 7 d. */
  isEmpty(value: T): boolean
  /** False: an empty answer is not stored at all (getSimilar, #349). */
  keepEmpty: boolean
}

const list = <T>(payload: unknown): T[] | undefined => (Array.isArray(payload) ? (payload as T[]) : undefined)
const noItems = (value: unknown[]) => value.length === 0

const POLICIES: { [K in Kind]: Policy<Answers[K]> } = {
  tag_top: { decode: list, isEmpty: noItems, keepEmpty: true },
  similar: { decode: list, isEmpty: noItems, keepEmpty: false },
  getInfo: { decode: (p) => (p === NOT_FOUND ? null : (p as ArtistEnrichment)), isEmpty: (v) => v === null, keepEmpty: true },
  search: { decode: list, isEmpty: noItems, keepEmpty: true },
}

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

/** A read-ahead that failed in part: `rows` are what the chunks that answered found. Any other key is unknown, not absent. */
class PartialRead extends Error {
  constructor(message: string, readonly rows: Map<string, CacheRow>) {
    super(message)
  }
}

async function readCacheRows(kind: Kind, keys: string[]): Promise<Map<string, CacheRow>> {
  const out = new Map<string, CacheRow>()
  const supabase = createServiceClient()
  const { data, error } = await readIn<CacheRow & { key: string }>(
    () => supabase.from('lastfm_cache').select('key, payload, fetched_at').eq('kind', kind),
    'key',
    keys,
  )
  for (const r of data) out.set(r.key, r)
  if (error) throw new PartialRead(error.message, out)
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
 * failed prefetch is logged and leaves the per-key reads to run as before; a
 * partly failed one keeps the rows it found. `keys` are names;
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
  } catch (err) {
    console.error(`[lfm-cache] prefetch failed kind=${kind} err=${err instanceof Error ? err.message : err}`)
    // The rows found are hits; every other key reads on its own, since its chunk may be the one that failed.
    if (err instanceof PartialRead) for (const [k, row] of err.rows) memo.set(`${kind}|${k}`, { row, at: Date.now() })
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
  return store.readMany ? batchedRead(store, kind, key) : store.read(kind, key)
}

// Reads of one kind asked in the same turn (a Promise.all over tags or names), per store: one readMany for them all.
type Waiter = { resolve(row: CacheRow | null): void; reject(err: unknown): void }
const pending = new WeakMap<CacheStore, Map<Kind, Map<string, Waiter[]>>>()

function batchedRead(store: CacheStore, kind: Kind, key: string): Promise<CacheRow | null> {
  let kinds = pending.get(store)
  if (!kinds) pending.set(store, (kinds = new Map()))
  let keys = kinds.get(kind)
  if (!keys) {
    const batch = (keys = new Map())
    kinds.set(kind, batch)
    queueMicrotask(() => {
      kinds!.delete(kind)
      // Never left hanging: anything flushReads did not settle is rejected.
      flushReads(store, kind, batch).catch((err) => { for (const ws of batch.values()) for (const w of ws) w.reject(err) })
    })
  }
  const waiting = keys.get(key) ?? []
  keys.set(key, waiting)
  return new Promise((resolve, reject) => waiting.push({ resolve, reject }))
}

/**
 * One key reads on its own, as before; a failed readMany leaves each key it did not answer to its own read. A key's
 * own read that fails (or throws) rejects its waiters, as the store's read did without batching.
 */
async function flushReads(store: CacheStore, kind: Kind, batch: Map<string, Waiter[]>): Promise<void> {
  const answer = (key: string, row: CacheRow | null) => { for (const w of batch.get(key)!) w.resolve(row) }
  const own = (key: string) => Promise.resolve().then(() => store.read(kind, key)).then(
    (row) => answer(key, row),
    (err) => { for (const w of batch.get(key)!) w.reject(err) },
  )
  if (batch.size === 1) return own([...batch.keys()][0])
  let rows: Map<string, CacheRow>
  try {
    rows = await Promise.resolve().then(() => store.readMany!(kind, [...batch.keys()]))
  } catch (err) {
    const found = err instanceof PartialRead ? err.rows : new Map<string, CacheRow>()
    await Promise.all([...batch.keys()].map((k) => (found.has(k) ? answer(k, found.get(k)!) : own(k))))
    return
  }
  for (const k of batch.keys()) answer(k, rows.get(k) ?? null)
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

// Within-request memoization, per kind and key: one live call however many callers ask at once. Clears on every
// server cold start; the Supabase table is the durable layer.
const inflight = new Map<string, Promise<unknown>>()

/**
 * The Last.fm read-through, one for every kind. A fresh stored answer is served (empties on the 12 h TTL, the rest
 * on 7 d); otherwise `fetchFn` runs and its answer is written behind. `fetchFn` MUST throw on a failed call
 * (non-2xx, timeout, network, an error body, a changed shape) so a failure is never cached. A failed call is
 * answered by an expired stored answer, except a stored "not found"; with nothing to answer from it THROWS, so a
 * caller can tell "down" from "none" (#352). `key` is lowercased.
 */
export function cached<K extends Kind>(
  kind: K,
  key: string,
  fetchFn: () => Promise<Answers[K]>,
  store: CacheStore = supabaseStore,
): Promise<Answers[K]> {
  const policy = POLICIES[kind] as Policy<Answers[K]>
  const cacheKey = key.toLowerCase()
  const slot = `${kind}|${cacheKey}`
  const running = inflight.get(slot) as Promise<Answers[K]> | undefined
  if (running) return running

  const promise = (async () => {
    const row = await readRow(store, kind, cacheKey)
    const stored = row ? policy.decode(row.payload) : undefined
    if (stored !== undefined && freshWithin(row!, policy.isEmpty(stored) ? NEG_TTL_MS : TTL_MS)) return stored
    let fresh: Answers[K]
    try {
      fresh = await fetchFn()
    } catch (err) {
      // An expired answer beats none; an expired "not found" is not an answer (a caller would save it for a week).
      if (stored != null) return stored
      throw err
    }
    if (policy.keepEmpty || !policy.isEmpty(fresh)) writeBehind(store, kind, cacheKey, fresh ?? NOT_FOUND)
    return fresh
  })()

  inflight.set(slot, promise)
  void promise.finally(() => { if (inflight.get(slot) === promise) inflight.delete(slot) }).catch(() => {})
  return promise
}

/**
 * The nightly delete of rows older than KEEP_MS, oldest first, in batches, starting none after `deadline`.
 * A failure is logged, never thrown. An age limit only: it does not cap the table's size.
 */
export async function pruneStaleCache(supabase: ReturnType<typeof createServiceClient>, deadline: number): Promise<void> {
  const cutoff = new Date(Date.now() - KEEP_MS).toISOString()
  let removed = 0
  for (let i = 0; i < PRUNE_BATCHES && Date.now() < deadline; i++) {
    // The last row of a full batch; none means what is left fits in one delete.
    const edge = await supabase
      .from('lastfm_cache')
      .select('fetched_at')
      .lt('fetched_at', cutoff)
      .order('fetched_at')
      .range(PRUNE_BATCH - 1, PRUNE_BATCH - 1)
    const last = edge.data?.[0]?.fetched_at as string | undefined
    const rows = supabase.from('lastfm_cache').delete({ count: 'exact' })
    const { error, count } = edge.error
      ? { error: edge.error, count: 0 }
      : await (last ? rows.lte('fetched_at', last) : rows.lt('fetched_at', cutoff))
    if (error) {
      console.error(`[lfm-cache] prune failed: ${error.message}`)
      break
    }
    removed += count ?? 0
    if (!last) break
  }
  console.log(`[lfm-cache] pruned ${removed} rows older than 90 days`)
}
