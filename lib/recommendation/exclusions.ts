/**
 * Exclusions — the one "never show this artist" policy (#175 D3) for the Feed
 * engine. Loads the user's exclusion state once and
 * answers one question: why (if at all) is this artist excluded?
 *
 *   - thumbs_down : an active thumbs-down feedback row
 *   - listened    : the user already knows them (see `playThreshold`)
 *   - liked       : an active thumbs-up or a save (policy `liked`, Feed only —
 *                   owner decision D1: liked/saved artists never come back)
 *   - cooldown    : passive `seen_at` within 7 days, or `skip_at` set
 *                   (permanent "Dismiss"; undo lives on the History page)
 *
 * A joint credit ("Jorge Rivera-Herrans & Cast of EPIC") is excluded for the
 * reason of its lead artist (`leadArtistName`) when that artist is thumbed
 * down, listened, liked/saved or dismissed (#290). The 7-day passive
 * `seen_at` cooldown is by id only: it is not a verdict on the artist.
 */

import type { SupabaseClient } from "@supabase/supabase-js"
import { artistNameKey, leadArtistName } from "@/lib/artist-identity"

export type ExclusionReason = "thumbs_down" | "listened" | "liked" | "cooldown"

export interface ExclusionPolicy {
  /**
   * A listened artist hides when `play_count > playThreshold`.
   */
  playThreshold: number
  /**
   * Also match every listened row by name (`lastfm_artist_name`, or the
   * roster name behind its `artist_id`), not only rows without an `artist_id`.
   */
  nameFallback: boolean
  /**
   * Hide thumbs-up and saved artists (Feed, #175 F-B). Their cache rows carry
   * a `seen_at`, so the 7-day cooldown alone would resurface them, and once
   * the nightly cron deletes the row they'd come back as new recs.
   */
  liked?: boolean
}

export interface Exclusions {
  /** First matching reason, in order thumbs_down → listened → liked → cooldown; null = showable. */
  reason(artist: { id: string; name: string }): ExclusionReason | null
}

const COOLDOWN_DAYS = 7
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Cooldown gate for one recommendation_cache row: a `skip_at` timestamp is a
 * permanent hide; a passive `seen_at` is a 7-day soft cooldown.
 */
export function isEligibleForCooldown(
  seenAt: string | null | undefined,
  skipAt: string | null | undefined,
  now: Date = new Date()
): boolean {
  if (skipAt) return false
  if (seenAt) {
    const days = (now.getTime() - new Date(seenAt).getTime()) / DAY_MS
    if (days < COOLDOWN_DAYS) return false
  }
  return true
}

/** PostgREST's default max-rows cap; a plain select silently truncates past it. */
const PAGE_SIZE = 1000

/** The slice of a PostgREST select builder keyset paging needs. */
interface KeysetQuery<T> {
  order(column: "id", opts: { ascending: boolean }): KeysetQuery<T>
  gt(column: "id", value: string): KeysetQuery<T>
  limit(n: number): PromiseLike<{ data: T[] | null; error: { message: string } | null }>
}

/**
 * Read EVERY row of a per-user query in PAGE_SIZE pages (#175 F16 — a heavy
 * Last.fm user easily has >1000 listened rows, and a truncated read silently
 * un-excludes the rest). Keyset paging on `id` (#175 R8): offset paging over
 * random-uuid order skips a row whenever an insert lands before the offset
 * mid-read. `query()` builds a fresh filtered select that includes `id`;
 * ordering, the `id > last` cursor and the limit are applied here. On a
 * mid-read page error the rows read so far are returned with the error —
 * callers already degrade that to "fewer exclusions" (logged by the caller).
 */
export async function readAllRows<T extends { id: string }>(
  query: () => KeysetQuery<T>,
): Promise<{ data: T[]; error: { message: string } | null }> {
  const rows: T[] = []
  let last: string | null = null
  for (;;) {
    let q = query().order("id", { ascending: true })
    if (last !== null) q = q.gt("id", last)
    const { data, error } = await q.limit(PAGE_SIZE)
    if (error) {
      console.error(`[exclusions] page read failed after ${rows.length} rows: ${error.message}`)
      return { data: rows, error }
    }
    const page = data ?? []
    rows.push(...page)
    if (page.length < PAGE_SIZE) return { data: rows, error: null }
    last = page[page.length - 1].id
  }
}

/** A many-to-one embed comes back as an object; the untyped client infers an array. */
type RosterName = { name: string | null }

type QueryRows<T> = PromiseLike<{ data: T[] | null; error?: { message: string } | null }>

/**
 * Reads a caller already has in flight (see `preloadExclusionRows`).
 * `listened` must hold every row with an `artist_id` (and
 * `lastfm_artist_name` when the policy uses `nameFallback`); `thumbsDown` the
 * user's active thumbs-down feedback — ALL rows (page with `readAllRows`).
 * Pass promises, not builders, so each read runs once however often it's awaited.
 */
export interface PreloadedRows {
  listened?: QueryRows<{ artist_id: string | null; play_count?: number | null; lastfm_artist_name?: string | null; artists?: RosterName | RosterName[] | null }>
  thumbsDown?: QueryRows<{ artist_id: string; created_at?: string }>
  /** Cooldown rows (seen within 7 days of the preload, and skipped); thumbs-up + saves (used when `policy.liked`). */
  seen?: QueryRows<{ artist_id: string }>
  skipped?: QueryRows<{ artist_id: string }>
  thumbsUp?: QueryRows<{ artist_id: string; created_at?: string }>
  saved?: QueryRows<{ artist_id: string }>
}

export async function loadExclusions(
  supabase: Pick<SupabaseClient, "from">,
  userId: string,
  policy: ExclusionPolicy,
  now: Date = new Date(),
  preloaded: PreloadedRows = {},
): Promise<Exclusions> {
  const none = Promise.resolve({ data: [] as { artist_id: string }[], error: null })
  const reads = await Promise.all([
    preloaded.listened ?? readListened(supabase, userId),
    preloaded.thumbsDown ?? readFeedbackIds(supabase, userId, "thumbs_down"),
    preloaded.seen ?? readSeen(supabase, userId, now),
    preloaded.skipped ?? readSkipped(supabase, userId),
    policy.liked ? (preloaded.thumbsUp ?? readFeedbackIds(supabase, userId, "thumbs_up")) : none,
    policy.liked ? (preloaded.saved ?? readSaved(supabase, userId)) : none,
  ])
  // A hide-list that failed to load would let blocked or already-passed artists into the Feed (#284).
  const failed = reads.find((r) => r.error)
  if (failed?.error) throw new Error(`exclusions read failed: ${failed.error.message}`)
  const [listened, thumbsDown, seen, skipped, thumbsUp, saved] = reads

  const listenedIds = new Set<string>()
  const listenedNames = new Set<string>()
  for (const row of listened.data ?? []) {
    if (row.play_count == null || row.play_count <= policy.playThreshold) continue
    if (row.artist_id) listenedIds.add(row.artist_id as string)
    if (!policy.nameFallback) continue
    // Name-matched too, so a duplicate record or other spelling can't slip through (#168).
    const roster = Array.isArray(row.artists) ? row.artists[0] : row.artists
    for (const n of [row.lastfm_artist_name, roster?.name]) {
      if (!n) continue
      listenedNames.add(artistNameKey(n))
      // A played credit makes its lead known too (#290).
      const lead = leadArtistName(n)
      if (lead) listenedNames.add(artistNameKey(lead))
    }
  }
  const thumbsDownIds = new Set((thumbsDown.data ?? []).map((r) => r.artist_id as string))
  const cooldownIds = new Set<string>()
  for (const r of [...(seen.data ?? []), ...(skipped.data ?? [])]) cooldownIds.add(r.artist_id as string)
  const likedIds = new Set([...(thumbsUp.data ?? []), ...(saved.data ?? [])].map((r) => r.artist_id as string))
  const skippedIds = new Set((skipped.data ?? []).map((r) => r.artist_id as string))

  // An explicit verdict also applies by name: the roster can hold several rows
  // for one artist (#168), and a verdict keyed on one uuid would stop applying
  // once the resolver lands on another. Same-name homonyms are hidden too.
  const names = await readNameKeys(supabase, [...thumbsDownIds, ...likedIds, ...skippedIds])
  const namesOf = (ids: Set<string>) => {
    const out = new Set<string>()
    for (const id of ids) {
      const key = names.get(id)
      if (key) out.add(key)
    }
    return out
  }
  const thumbsDownNames = namesOf(thumbsDownIds)
  const likedNames = namesOf(likedIds)
  const skippedNames = namesOf(skippedIds)

  return {
    reason(artist) {
      const key = artistNameKey(artist.name)
      const lead = leadArtistName(artist.name)
      const leadKey = lead ? artistNameKey(lead) : null
      const named = (set: Set<string>) => set.has(key) || (leadKey !== null && set.has(leadKey))
      if (thumbsDownIds.has(artist.id) || named(thumbsDownNames)) return "thumbs_down"
      if (listenedIds.has(artist.id) || named(listenedNames)) return "listened"
      if (likedIds.has(artist.id) || named(likedNames)) return "liked"
      if (cooldownIds.has(artist.id) || named(skippedNames)) return "cooldown"
      return null
    },
  }
}

/** uuid → artistNameKey for roster rows. Throws on a failed read: both callers use it to block artists by name (#284). */
export async function readNameKeys(supabase: Pick<SupabaseClient, "from">, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const CHUNK = 200 // `.in()` goes in the URL; 200 uuids stay well under the limit
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { data, error } = await supabase.from("artists").select("id, name").in("id", ids.slice(i, i + CHUNK))
    if (error) throw new Error(`artists name read failed: ${error.message}`)
    for (const row of data ?? []) if (row.name) out.set(row.id as string, artistNameKey(row.name as string))
  }
  return out
}

/**
 * Start every policy-independent read once (listened, thumbs-down, the cooldown
 * rows as of `now`, thumbs-up, saves), to share across several
 * `loadExclusions` calls via `preloaded` — e.g. the Feed's softening reruns,
 * which differ only in play threshold — and with the seed gather (thumbs-up, thumbs-down, saves).
 */
export function preloadExclusionRows(
  supabase: Pick<SupabaseClient, "from">,
  userId: string,
  now: Date = new Date(),
): Required<PreloadedRows> & { thumbsUp: ReturnType<typeof readFeedbackIds>; saved: ReturnType<typeof readSaved> } {
  return {
    listened: readListened(supabase, userId),
    thumbsDown: readFeedbackIds(supabase, userId, "thumbs_down"),
    seen: readSeen(supabase, userId, now),
    skipped: readSkipped(supabase, userId),
    thumbsUp: readFeedbackIds(supabase, userId, "thumbs_up"),
    saved: readSaved(supabase, userId),
  }
}

function readSeen(supabase: Pick<SupabaseClient, "from">, userId: string, now: Date) {
  const cooldownStart = new Date(now.getTime() - COOLDOWN_DAYS * DAY_MS).toISOString()
  return readAllRows<{ id: string; artist_id: string }>(() =>
    supabase
      .from("recommendation_cache")
      .select("id, artist_id")
      .eq("user_id", userId)
      .not("seen_at", "is", null)
      .gte("seen_at", cooldownStart),
  )
}

function readSkipped(supabase: Pick<SupabaseClient, "from">, userId: string) {
  return readAllRows<{ id: string; artist_id: string }>(() =>
    supabase.from("recommendation_cache").select("id, artist_id").eq("user_id", userId).not("skip_at", "is", null),
  )
}

export function readSaved(supabase: Pick<SupabaseClient, "from">, userId: string) {
  return readAllRows<{ id: string; artist_id: string }>(() =>
    supabase.from("saves").select("id, artist_id").eq("user_id", userId),
  )
}

function readListened(supabase: Pick<SupabaseClient, "from">, userId: string) {
  return readAllRows<{ id: string; artist_id: string | null; lastfm_artist_name: string | null; play_count: number | null; artists: RosterName | RosterName[] | null }>(() =>
    supabase.from("listened_artists").select("id, artist_id, lastfm_artist_name, play_count, artists(name)").eq("user_id", userId),
  )
}

/** The user's active thumbs-down / thumbs-up feedback, every row (paged). */
export function readFeedbackIds(
  supabase: Pick<SupabaseClient, "from">,
  userId: string,
  signal: "thumbs_down" | "thumbs_up",
) {
  return readAllRows<{ id: string; artist_id: string; created_at?: string }>(() =>
    supabase.from("feedback").select("id, artist_id, created_at").eq("user_id", userId).eq("signal", signal).is("deleted_at", null),
  )
}
