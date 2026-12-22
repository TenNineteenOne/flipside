import type { createServiceClient } from "@/lib/supabase/server"
import { ArtistIdentity } from "@/lib/artist-identity"
import { resolveUnresolvedArtistIds } from "@/lib/history/id-resolver"

type SupabaseClient = ReturnType<typeof createServiceClient>

export type ListenSource = "lastfm" | "statsfm"

/**
 * One listened artist from a history source. `spotifyId` is evidence (mint by id).
 * `plays` is the source's REAL play count for the artist, when it gives one (#215); none counts as one play.
 */
export interface Listen {
  name: string
  spotifyId?: string | null
  plays?: number
}

/** key → play count. */
type PlaysByKey = Map<string, number>

/**
 * A listen without a count is one play. Both sources send their whole list on every pull, so counting
 * sightings would add one per sync and make the artist "known" after six (#348).
 */
function notePlays(map: PlaysByKey, key: string, plays: number | undefined): void {
  map.set(key, Math.max(map.get(key) ?? 0, plays ?? 1))
}

const LOG_PREFIX: Record<ListenSource, string> = {
  lastfm: "[accumulateLastFmHistory]",
  statsfm: "[accumulateStatsFmHistory]",
}

// `.in()` goes in the request URL: 200 uuids per request stays well under the
// URL length limit; 500 uuids was ~18 KB (#222). Names get fewer: percent-encoded,
// 200 Cyrillic ones were ~21 KB.
const CHUNK = 200
const NAME_CHUNK = 50
// How many reads or single-row writes run at once.
const WRITE_CONCURRENCY = 8

/**
 * History ingest pipeline — the ONE place that turns a source's listens into
 * `listened_artists` rows. Sources only fetch + map. Order (load-bearing):
 *
 *  1. listens WITH a spotifyId → mint/resolve uuids via the identity doorway
 *     (rule 1: by spotify_id) → upsert keyed on `artist_id`;
 *  2. listens WITHOUT one → upsert name-only rows keyed on `lastfm_artist_name`;
 *  3. `resolveListens`, separately because it is slow (Last.fm lookups), turns
 *     name-only rows into `artist_id`s. The Feed already skips name-only rows by name.
 */
export async function saveListens(
  supabase: SupabaseClient,
  userId: string,
  source: ListenSource,
  listens: Listen[],
): Promise<void> {
  const logPrefix = LOG_PREFIX[source]

  const withId = listens.filter((l) => l.spotifyId)
  const names: PlaysByKey = new Map()
  for (const l of listens) if (!l.spotifyId) notePlays(names, l.name, l.plays)

  if (withId.length > 0) {
    const idMap = await new ArtistIdentity(supabase).ensureBySpotifyId(withId)
    const uuids: PlaysByKey = new Map()
    for (const l of withId) {
      const uuid = idMap.get(l.spotifyId as string)
      if (uuid) notePlays(uuids, uuid, l.plays)
    }
    if (uuids.size === 0) {
      console.log(`${logPrefix} resolved batch no uuids minted`)
    } else {
      await upsertListened(supabase, userId, source, "artist_id", uuids)
    }
  }
  await upsertListened(supabase, userId, source, "lastfm_artist_name", names)
}

/** A failure is logged, never thrown: the rows left over are picked up by the next pull. */
export async function resolveListens(supabase: SupabaseClient, userId: string, source: ListenSource): Promise<void> {
  try {
    await resolveUnresolvedArtistIds({ supabase, userId })
  } catch (err) {
    console.error(`${LOG_PREFIX[source]} Resolution pass failed:`, err instanceof Error ? err.message : err)
  }
}

/**
 * select-existing → partition insert-vs-update → batch insert (per-row fallback
 * on a 23505 conflict) → play_count write, for one key column (#C7).
 *
 * play_count (#215): a key's count is stored on insert, and an existing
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
  keyColumn: "artist_id" | "lastfm_artist_name",
  plays: PlaysByKey,
): Promise<void> {
  const keys = [...plays.keys()]
  if (keys.length === 0) return
  const logPrefix = LOG_PREFIX[source]
  const label = keyColumn === "artist_id" ? "resolved" : "names"
  const now = new Date().toISOString()

  const readExisting = (chunk: string[]) =>
    supabase.from("listened_artists").select(`id, ${keyColumn}, play_count`).eq("user_id", userId).in(keyColumn, chunk)
  const chunkResults: Array<Awaited<ReturnType<typeof readExisting>>> = []
  for (const group of chunked(chunked(keys, keyColumn === "lastfm_artist_name" ? NAME_CHUNK : CHUNK), WRITE_CONCURRENCY)) {
    chunkResults.push(...(await Promise.all(group.map(readExisting))))
  }

  const existingMap = new Map<string, { id: string; playCount: number }>()
  for (const { data, error } of chunkResults) {
    if (error) throw new Error(`${logPrefix} Batch select (${label}) error: ${error.message}`)
    for (const row of (data ?? []) as Array<Record<string, unknown>>) {
      const key = row[keyColumn] as string | null
      if (key) existingMap.set(key, { id: row.id as string, playCount: (row.play_count as number | null) ?? 0 })
    }
  }

  const toInsert: Array<{
    user_id: string
    artist_id: string | null
    lastfm_artist_name: string | null
    source: string
    play_count: number
    last_seen_at: string
  }> = []
  const seenIds: string[] = [] // last_seen_at now…
  const raiseIds = new Map<number, string[]>() // …and play_count raised to the key (count → row ids)
  for (const [key, count] of plays) {
    const existing = existingMap.get(key)
    if (!existing) {
      toInsert.push({
        user_id: userId,
        artist_id: keyColumn === "artist_id" ? key : null,
        lastfm_artist_name: keyColumn === "lastfm_artist_name" ? key : null,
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
        // A concurrent sync from another source already inserted a row for one
        // of these keys (name-only via the unresolved-name unique, or artist_id
        // via the (user_id, artist_id) unique). Retry per-row so one conflict
        // doesn't drop the batch; a per-row 23505 means the row exists → raise
        // it to this source's count.
        const retry = async (row: (typeof toInsert)[number]) => {
          const { error: rowErr } = await table().insert(row)
          if (!rowErr) return
          if (rowErr.code !== "23505") throw new Error(`${logPrefix} Row insert (${label}) error: ${rowErr.message}`)
          const key = (keyColumn === "artist_id" ? row.artist_id : row.lastfm_artist_name) as string
          writes.push(() =>
            table().update({ play_count: row.play_count, last_seen_at: now }).eq("user_id", userId).eq(keyColumn, key).lt("play_count", row.play_count),
          )
        }
        for (const rows of chunked(toInsert, WRITE_CONCURRENCY)) await Promise.all(rows.map(retry))
      } else {
        throw new Error(`${logPrefix} Batch insert (${label}) error: ${insertError.message}`)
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
      if (error) console.error(`${logPrefix} Batch update (${label}) error:`, error.message)
    }
  }

  console.log(`${logPrefix} ${label} batch insert=${toInsert.length} update=${seenIds.length}`)
}

function chunked<T>(items: T[], size = CHUNK): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}
