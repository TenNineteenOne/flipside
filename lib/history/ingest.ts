import type { createServiceClient } from "@/lib/supabase/server"
import { resolveUnresolvedArtistIds } from "@/lib/history/id-resolver"
import { inText } from "@/lib/supabase/in-text"
import { IN_CHUNK } from "@/lib/supabase/in-chunk"
import { readAllRows } from "@/lib/supabase/read-all-rows"

type SupabaseClient = ReturnType<typeof createServiceClient>

export type ListenSource = "lastfm" | "statsfm"

/**
 * One listened artist from a history source, by name: neither source's ids are used (#168).
 * `plays` is the source's REAL play count for the artist, when it gives one (#215); none counts as one play.
 */
export interface Listen {
  name: string
  plays?: number
}

/** name → play count. */
type PlaysByName = Map<string, number>

// `.in()` goes in the request URL: ids go IN_CHUNK per request (lib/supabase/in-chunk.ts). Names get fewer:
// percent-encoded, 200 Cyrillic ones were ~21 KB.
const CHUNK = IN_CHUNK
const NAME_CHUNK = 50
/** Shorter lists read their rows back by name (one round of requests); longer ones read all the user's rows in pages. */
const NAME_READ_MAX = 200
// How many single-row writes run at once.
const WRITE_CONCURRENCY = 8

/**
 * History ingest pipeline — the ONE place that turns a source's listens into
 * `listened_artists` rows. Sources only fetch + map.
 *
 *  1. `saveListens` upserts name-only rows keyed on `lastfm_artist_name`;
 *  2. `resolveListens`, separately because it is slow (Last.fm lookups), turns
 *     name-only rows into `artist_id`s. The Feed already skips name-only rows by name.
 */
export async function saveListens(
  supabase: SupabaseClient,
  userId: string,
  source: ListenSource,
  listens: Listen[],
): Promise<void> {
  // A listen without a count is one play. Both sources send their whole list on every pull, so counting
  // sightings would add one per sync and make the artist "known" after six (#348).
  const plays: PlaysByName = new Map()
  for (const l of listens) plays.set(l.name, Math.max(plays.get(l.name) ?? 0, l.plays ?? 1))
  await upsertListened(supabase, userId, source, plays)
}

/** Never throws (the resolver logs its failures): the rows left over are picked up by the next pull. */
export function resolveListens(supabase: SupabaseClient, userId: string): Promise<void> {
  return resolveUnresolvedArtistIds({ supabase, userId })
}

/**
 * read the user's rows → partition insert-vs-update → batch insert (per-row fallback
 * on a 23505 conflict) → play_count write (#C7).
 *
 * play_count (#215): a name's count is stored on insert, and an existing
 * row is only ever RAISED to it (`play_count < n` guard in the UPDATE, so a
 * concurrent sync from the other source can't be lowered). Re-reading the same
 * list never raises a row (#348). Rows written before #215 hold sync counts and
 * are raised the same way.
 *
 * Throws on a failed select or insert so the sync reports failure; a failed
 * play_count write on an existing row is only logged.
 */
async function upsertListened(
  supabase: SupabaseClient,
  userId: string,
  source: ListenSource,
  plays: PlaysByName,
): Promise<void> {
  if (plays.size === 0) return
  const logPrefix = `[history] ingest source=${source}`
  const now = new Date().toISOString()

  type Existing = { id: string; lastfm_artist_name: string | null; play_count: number | null }
  const rowsOf = () => supabase.from("listened_artists").select("id, lastfm_artist_name, play_count").eq("user_id", userId)
  const existing = plays.size < NAME_READ_MAX
    ? await Promise.all(chunked([...plays.keys()], NAME_CHUNK).map((names) => rowsOf().filter("lastfm_artist_name", "in", inText(names))))
      .then((reads) => ({ data: reads.flatMap((r) => (r.data ?? []) as Existing[]), error: reads.find((r) => r.error)?.error ?? null }))
    // A long list: every row the user has, in 1000-row pages, rather than a request per 50 names.
    : await readAllRows<Existing>(rowsOf, "history")
  if (existing.error) throw new Error(`${logPrefix} Batch select error: ${existing.error.message}`)
  const existingMap = new Map<string, { id: string; playCount: number }>()
  for (const row of existing.data) {
    if (row.lastfm_artist_name) existingMap.set(row.lastfm_artist_name, { id: row.id, playCount: row.play_count ?? 0 })
  }

  const toInsert: Array<{
    user_id: string
    artist_id: null
    lastfm_artist_name: string
    source: string
    play_count: number
    last_seen_at: string
  }> = []
  const seenIds: string[] = [] // last_seen_at now…
  const raiseIds = new Map<number, string[]>() // …and play_count raised to the name's (count → row ids)
  for (const [key, count] of plays) {
    const existing = existingMap.get(key)
    if (!existing) {
      toInsert.push({
        user_id: userId,
        artist_id: null,
        lastfm_artist_name: key,
        source,
        play_count: count,
        last_seen_at: now,
      })
    } else {
      seenIds.push(existing.id)
      if (count > existing.playCount) raiseIds.set(count, [...(raiseIds.get(count) ?? []), existing.id])
    }
  }

  type Write = () => PromiseLike<{ error: { message: string } | null }>
  const writes: Write[] = []
  const table = () => supabase.from("listened_artists")

  if (toInsert.length > 0) {
    const { error: insertError } = await table().insert(toInsert)
    if (insertError) {
      if (insertError.code === "23505") {
        // A concurrent sync from another source already inserted a name-only row
        // for one of these names (the unresolved-name unique). Retry per-row so one
        // conflict doesn't drop the batch; a per-row 23505 means the row exists →
        // raise it to this source's count.
        const retry = async (row: (typeof toInsert)[number]) => {
          const { error: rowErr } = await table().insert(row)
          if (!rowErr) return
          if (rowErr.code !== "23505") throw new Error(`${logPrefix} Row insert error: ${rowErr.message}`)
          writes.push(() =>
            table().update({ play_count: row.play_count, last_seen_at: now }).eq("user_id", userId).eq("lastfm_artist_name", row.lastfm_artist_name).lt("play_count", row.play_count),
          )
        }
        for (const rows of chunked(toInsert, WRITE_CONCURRENCY)) await Promise.all(rows.map(retry))
      } else {
        throw new Error(`${logPrefix} Batch insert error: ${insertError.message}`)
      }
    }
  }

  for (const chunk of chunked(seenIds)) {
    writes.push(() => table().update({ last_seen_at: now }).eq("user_id", userId).in("id", chunk))
  }
  for (const [count, ids] of raiseIds) {
    for (const chunk of chunked(ids)) {
      writes.push(() => table().update({ play_count: count }).eq("user_id", userId).in("id", chunk).lt("play_count", count))
    }
  }

  for (let i = 0; i < writes.length; i += WRITE_CONCURRENCY) {
    const results = await Promise.all(writes.slice(i, i + WRITE_CONCURRENCY).map((write) => write()))
    for (const { error } of results) {
      // Soft: the rows exist; throwing would 500 a sync whose inserts landed.
      if (error) console.error(`${logPrefix} Batch update error:`, error.message)
    }
  }

  console.log(`${logPrefix} batch insert=${toInsert.length} update=${seenIds.length}`)
}

function chunked<T>(items: T[], size = CHUNK): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}
