/**
 * The gate — the one "never show this artist" policy (#175 D3) for the Feed
 * engine. Reads the user's hide lists once per build (its softened runs share
 * them, see `preloadExclusionRows`) and answers one question: why (if at all) may this artist not be shown?
 *
 *   - favourite   : their listening history says they like the artist
 *   - picked      : chosen in onboarding or Settings
 *   - thumbs_down : an active thumbs-down feedback row
 *   - listened    : the user already knows them (see `playThreshold`)
 *   - liked       : an active thumbs-up or a save (owner decision D1:
 *                   liked/saved artists never come back)
 *   - cooldown    : passive `seen_at` within 7 days, or `skip_at` set
 *                   (permanent "Dismiss"; undo lives on the History page)
 *   - starting    : this run starts from the artist
 *
 * A joint credit ("Jorge Rivera-Herrans & Cast of EPIC") is hidden for the
 * reason of its lead artist (`leadArtistName`) when that artist is a favourite,
 * picked, thumbed down, listened, liked/saved or dismissed (#290). The 7-day passive
 * `seen_at` cooldown is by id only: it is not a verdict on the artist.
 */

import type { SupabaseClient } from "@supabase/supabase-js"
import { artistNameKey, leadArtistName } from "@/lib/artist-identity"
import { COOLDOWN_DAYS, FeedQueue } from "@/lib/feed-queue"
import { readAllRows, readIn } from "@/lib/supabase/list-read"
import type { createServiceClient } from "@/lib/supabase/server"

type ServiceClient = ReturnType<typeof createServiceClient>

/** Where a candidate comes from: similar artists, neighbouring genres, or the far pool. One rule differs (T16). */
export type Pool = "similar" | "bleed" | "far"

type HideReason = "favourite" | "picked" | "thumbs_down" | "listened" | "liked" | "cooldown" | "starting"

/** First matching reason, in the order of `HideReason`; null = showable. */
export type Gate = (artist: { id: string; name: string }, pool: Pool) => HideReason | null

export interface GateRun {
  /**
   * A listened artist hides when `play_count > playThreshold`.
   */
  playThreshold: number
  /** The artists this run starts from. */
  starting: string[]
  /** All of them, also past the seed cap. */
  picks: string[]
  favourites: string[]
  /** Favourites dropped for a pass (`Start.passedFavourites`): hidden as passed under any spelling (T18, #313). */
  passedFavourites?: string[]
}

const DAY_MS = 24 * 60 * 60 * 1000

/** A many-to-one embed comes back as an object; the untyped client infers an array. */
type RosterName = { name: string | null }

/** The hide-list reads, in flight. Promises, so each read runs once however often it's awaited. */
export type PreloadedRows = ReturnType<typeof preloadExclusionRows>

/** Rejects if any hide-list read fails. */
export async function loadGate(
  supabase: ServiceClient,
  userId: string,
  run: GateRun,
  now: Date = new Date(),
  preloaded: PreloadedRows = preloadExclusionRows(supabase, userId, now),
): Promise<Gate> {
  const reads = await Promise.all([
    preloaded.listened,
    preloaded.thumbsDown,
    preloaded.seen,
    preloaded.skipped,
    preloaded.thumbsUp,
    preloaded.saved,
  ])
  // A hide-list that failed to load would let blocked or already-passed artists into the Feed (#284).
  const failed = reads.find((r) => r.error)
  if (failed?.error) throw new Error(`exclusions read failed: ${failed.error.message}`)
  const [listened, thumbsDown, seen, skipped, thumbsUp, saved] = reads

  const listenedIds = new Set<string>()
  const listenedNames = new Set<string>()
  for (const row of listened.data ?? []) {
    if (row.play_count == null || row.play_count <= run.playThreshold) continue
    if (row.artist_id) listenedIds.add(row.artist_id as string)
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
  for (const name of run.passedFavourites ?? []) thumbsDownNames.add(artistNameKey(name))
  const likedNames = namesOf(likedIds)
  const skippedNames = namesOf(skippedIds)

  /** Same artist, other spelling: "Tyler the Creator" for "Tyler, The Creator". */
  const favouriteKeys = new Set(run.favourites.map(artistNameKey))
  const pickKeys = new Set(run.picks.map(artistNameKey))
  const exactNames = new Set([...run.starting, ...run.picks, ...run.favourites].map((n) => n.toLowerCase()))

  return (artist, pool) => {
    const key = artistNameKey(artist.name)
    const lead = leadArtistName(artist.name)
    const leadKey = lead ? artistNameKey(lead) : null
    const named = (set: Set<string>) => set.has(key) || (leadKey !== null && set.has(leadKey))
    if (named(favouriteKeys)) return "favourite"
    if (named(pickKeys)) return "picked"
    if (thumbsDownIds.has(artist.id) || named(thumbsDownNames)) return "thumbs_down"
    if (listenedIds.has(artist.id) || named(listenedNames)) return "listened"
    if (likedIds.has(artist.id) || named(likedNames)) return "liked"
    if (cooldownIds.has(artist.id) || named(skippedNames)) return "cooldown"
    // T16 (#313): among similar artists the engine only leaves out the starting names themselves, not a credit they lead.
    if (pool !== "similar" && (exactNames.has(artist.name.toLowerCase()) || (lead && exactNames.has(lead.toLowerCase())))) return "starting"
    return null
  }
}

/** uuid → artistNameKey for roster rows. Throws on a failed read: both callers use it to block artists by name (#284). */
export async function readNameKeys(supabase: Pick<SupabaseClient, "from">, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const { data, error } = await readIn<{ id: string; name: string | null }>(() => supabase.from("artists").select("id, name"), "id", ids)
  if (error) throw new Error(`artists name read failed: ${error.message}`)
  for (const row of data) if (row.name) out.set(row.id, artistNameKey(row.name))
  return out
}

/**
 * Start every hide-list read once (listened, thumbs-down, the cooldown
 * rows as of `now`, thumbs-up, saves), to share across several
 * `loadGate` calls via `preloaded` — e.g. the Feed's softening reruns,
 * which differ only in play threshold — and with the seed gather (thumbs-up, thumbs-down, saves).
 */
export function preloadExclusionRows(
  supabase: ServiceClient,
  userId: string,
  now: Date = new Date(),
) {
  return {
    listened: readListened(supabase, userId),
    thumbsDown: readFeedbackIds(supabase, userId, "thumbs_down"),
    seen: readSeen(supabase, userId, now),
    skipped: new FeedQueue(supabase, userId).dismissed(),
    thumbsUp: readFeedbackIds(supabase, userId, "thumbs_up"),
    saved: readSaved(supabase, userId),
  }
}

/** Artists the user met within the cooldown. */
const readSeen = (supabase: ServiceClient, userId: string, now: Date) =>
  new FeedQueue(supabase, userId).met(new Date(now.getTime() - COOLDOWN_DAYS * DAY_MS))

function readSaved(supabase: Pick<SupabaseClient, "from">, userId: string) {
  return readAllRows<{ id: string; artist_id: string; created_at?: string }>(() =>
    supabase.from("saves").select("id, artist_id, created_at").eq("user_id", userId),
  )
}

function readListened(supabase: Pick<SupabaseClient, "from">, userId: string) {
  return readAllRows<{ id: string; artist_id: string | null; lastfm_artist_name: string | null; play_count: number | null; artists: RosterName | RosterName[] | null }>(() =>
    supabase.from("listened_artists").select("id, artist_id, lastfm_artist_name, play_count, artists(name)").eq("user_id", userId),
  )
}

/** The user's active thumbs-down / thumbs-up feedback, every row (paged). */
function readFeedbackIds(
  supabase: Pick<SupabaseClient, "from">,
  userId: string,
  signal: "thumbs_down" | "thumbs_up",
) {
  return readAllRows<{ id: string; artist_id: string; created_at?: string }>(() =>
    supabase.from("feedback").select("id, artist_id, created_at").eq("user_id", userId).eq("signal", signal).is("deleted_at", null),
  )
}
