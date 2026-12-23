import { createServiceClient } from "@/lib/supabase/server"
import { ArtistIdentity } from "@/lib/artist-identity"
import { lastfm } from "@/lib/lastfm"

// ── Name → artist_id (uuid) resolution ───────────────────────────────────────

const RESOLUTION_BATCH_SIZE = 10
/** Per pull, most played first: each one is a Last.fm lookup, and the Feed skips the rest by name. */
const RESOLUTION_LIMIT = 500
/** A name Last.fm did not know is asked again after this long; one it failed to answer, after TRANSIENT_RETRY_DAYS. */
const RETRY_DAYS = 7
const TRANSIENT_RETRY_DAYS = 1

interface UnresolvedRow {
  id: string
  lastfm_artist_name: string
}

/**
 * For every name-only listened_artists row belonging to `userId` —
 * `artist_id IS NULL AND lastfm_artist_name IS NOT NULL` — that hasn't been
 * attempted in the last 7 days, resolve the canonical `artist_id` (uuid) via the
 * artist-identity doorway (`ArtistIdentity.resolve`) with a Last.fm getInfo
 * lookup (cached). No live Spotify call: the spotify_id is backfilled later by
 * the #159 MusicBrainz worker.
 *
 * - Resolved   → write artist_id, update id_resolution_attempted_at
 * - No match   → leave artist_id null, update timestamp (retry after 7 days)
 *
 * Processed in batches of RESOLUTION_BATCH_SIZE. The getInfo calls are cached
 * and share the global Last.fm limiter, so this stays within rate budget.
 * Never throws — all errors are logged so the parent sync call is not disrupted.
 */
export async function resolveUnresolvedArtistIds(params: {
  supabase: ReturnType<typeof createServiceClient>
  userId: string
}): Promise<void> {
  const { supabase, userId } = params

  // 1. Fetch unresolved rows for this user: genuine name-only rows
  //    (artist_id null AND a name present) not attempted in the last 7 days.
  const { data: rows, error: fetchError } = await supabase
    .from("listened_artists")
    .select("id, lastfm_artist_name")
    .eq("user_id", userId)
    .is("artist_id", null)
    .not("lastfm_artist_name", "is", null)
    .or(
      "id_resolution_attempted_at.is.null,id_resolution_attempted_at.lt." +
        new Date(Date.now() - RETRY_DAYS * 86_400_000).toISOString()
    )
    .order("play_count", { ascending: false, nullsFirst: false })
    .limit(RESOLUTION_LIMIT)

  if (fetchError) {
    console.error(
      "[resolveLastFmArtistIds] Failed to fetch unresolved rows:",
      fetchError.message
    )
    return
  }

  const unresolved = (rows ?? []) as UnresolvedRow[]
  if (unresolved.length === 0) return

  console.log(`[resolveLastFmArtistIds] Resolving ${unresolved.length} artist(s) for user ${userId}`)

  // 2. Process in batches
  for (let i = 0; i < unresolved.length; i += RESOLUTION_BATCH_SIZE) {
    const batch = unresolved.slice(i, i + RESOLUTION_BATCH_SIZE)
    await resolveLastFmBatch({ supabase, userId, batch })
  }
}

/**
 * Try to set artist_id on `orphanId`. If a row with the same
 * (user_id, artist_id) already exists (unique constraint 23505), merge the
 * orphan into the existing row (higher play_count, later last_seen_at) and
 * delete the orphan.
 *
 * Safeguard: if the merge can't find the target row by artist_id (the gap
 * 3-row edge where the conflicting row is identified by some other column),
 * log `merge-miss` and return `{merged:false}` rather than looping.
 */
async function resolveOrMergeRow(params: {
  supabase: ReturnType<typeof createServiceClient>
  userId: string
  orphanId: string
  /** The orphan's name: the surviving row is given it when it has none (#352). */
  name: string
  artistId: string
  now: string
}): Promise<{ merged: boolean; error?: string }> {
  const { supabase, userId, orphanId, name, artistId, now } = params

  const { error: updateErr } = await supabase
    .from("listened_artists")
    .update({ artist_id: artistId, id_resolution_attempted_at: now })
    .eq("id", orphanId)

  if (!updateErr) return { merged: false }
  if (updateErr.code !== "23505") return { merged: false, error: updateErr.message }

  const { data: orphan, error: orphanErr } = await supabase
    .from("listened_artists")
    .select("play_count, last_seen_at")
    .eq("id", orphanId)
    .maybeSingle()

  const { data: target } = await supabase
    .from("listened_artists")
    .select("id, play_count, last_seen_at, lastfm_artist_name")
    .eq("user_id", userId)
    .eq("artist_id", artistId)
    .maybeSingle()

  if (!target) {
    // 23505 tripped but we can't locate the conflicting row by artist_id.
    // Don't loop — leave the orphan in place (still name-only) and move on.
    console.log(`[id-resolver] merge-miss artist_id=${artistId} orphan=${orphanId}`)
    return { merged: false }
  }

  if (orphanErr || !orphan) {
    // Can't read the orphan's plays — deleting it now would lose them. Leave it.
    console.log(`[id-resolver] merge-orphan-read-fail orphan=${orphanId} err="${orphanErr?.message ?? "no row"}"`)
    return { merged: false, error: orphanErr?.message ?? "orphan row not found" }
  }

  // Both rows count plays of the SAME artist (real counts since #215), so keep
  // the higher: adding would double-count, and again on every later sync (a
  // Last.fm sync re-creates the name-only orphan whenever the target has no name).
  // Each write only raises (`.lt` in the UPDATE, as ingest's), so a concurrent sync's higher count or newer
  // last_seen_at is never moved back (review 3 defect 6). One at a time: the first failure stops the merge.
  type Write = () => PromiseLike<{ error: { message: string } | null }>
  const table = () => supabase.from("listened_artists")
  const orphanPlays = orphan.play_count ?? 0
  const writes: Write[] = []
  if (orphanPlays > (target.play_count ?? 0)) {
    writes.push(() => table().update({ play_count: orphanPlays }).eq("id", target.id).lt("play_count", orphanPlays))
  }
  if (new Date(orphan.last_seen_at).getTime() > new Date(target.last_seen_at).getTime()) {
    writes.push(() => table().update({ last_seen_at: orphan.last_seen_at }).eq("id", target.id).lt("last_seen_at", orphan.last_seen_at))
  }
  // A survivor with no name (an old stats.fm id row) is named now, or every pull would re-make the orphan and repeat this (#352).
  // Only while it has none: two orphan spellings merging at once keep the first name, not the last.
  if (!target.lastfm_artist_name) writes.push(() => table().update({ lastfm_artist_name: name }).eq("id", target.id).is("lastfm_artist_name", null))
  let mergeErr: { message: string } | null = null
  for (const write of writes) {
    mergeErr = (await write()).error
    if (mergeErr) break
  }
  if (mergeErr) {
    // Only delete the orphan once its plays are safely folded into the target.
    console.log(`[id-resolver] merge-update-fail target=${target.id} orphan=${orphanId} err="${mergeErr.message}"`)
    return { merged: false, error: mergeErr.message }
  }

  const { error: deleteErr } = await supabase.from("listened_artists").delete().eq("id", orphanId)
  if (deleteErr) {
    // Plays are already merged; a surviving orphan would double-count. Log loudly.
    console.log(`[id-resolver] merge-delete-fail orphan=${orphanId} err="${deleteErr.message}"`)
    return { merged: true, error: deleteErr.message }
  }
  return { merged: true }
}

async function resolveLastFmBatch(params: {
  supabase: ReturnType<typeof createServiceClient>
  userId: string
  batch: UnresolvedRow[]
}): Promise<void> {
  const { supabase, userId } = params
  // Rows stored before the Last.fm boundary trimmed names: "Radiohead " must land on "Radiohead".
  const batch = params.batch.map((r) => ({ ...r, lastfm_artist_name: r.lastfm_artist_name.trim() }))
  const now = new Date().toISOString()

  // 2a. Resolve the batch through the artist-identity doorway. An unambiguous
  //     `artists` name hit is used directly; otherwise — since the NAME is
  //     already known — confirm the artist exists via Last.fm getInfo (cached)
  //     and land on the stable by-name row (minting one if none exists).
  //     spotify_id is backfilled later by the #159 MB worker.
  const identity = new ArtistIdentity(supabase)
  // One cache SELECT for the whole batch's getInfo answers, ahead of the per-name lookups (#352).
  await lastfm.prefetch("getInfo", batch.map((r) => r.lastfm_artist_name))
  // Names getInfo confirmed — absent from `resolved` afterwards means the mint failed.
  const confirmed = new Set<string>()
  // Names whose getInfo FAILED, as opposed to answering "not found": not stamped for a week (#284).
  const failed = new Set<string>()
  const resolved = await identity.resolve(
    batch.map((r) => r.lastfm_artist_name),
    async (name) => {
      try {
        const enrichment = await lastfm.artistInfo(name)
        if (!enrichment) {
          // Genuine "artist not found" (or no apiKey).
          console.log(`[resolveLastFmArtistIds] no-getInfo name="${name}" → unresolved`)
          return null
        }
        confirmed.add(name)
        return { name, genres: enrichment.genres, popularity: enrichment.popularity }
      } catch (err) {
        failed.add(name)
        console.error(
          `[resolveLastFmArtistIds] getInfo/mint threw for "${name}":`,
          err instanceof Error ? err.message : err
        )
        return null
      }
    },
  )

  for (const row of batch) {
    const artist = resolved.get(row.lastfm_artist_name)
    if (!artist && confirmed.has(row.lastfm_artist_name)) {
      // Mint failed → treat as no-match (degrade, don't throw).
      console.log(`[resolveLastFmArtistIds] mint-failed name="${row.lastfm_artist_name}" → unresolved`)
      failed.add(row.lastfm_artist_name) // the database failed, not Last.fm's answer: retry in a day
    }

    // Write result (resolved uuid or null) + update timestamp.
    // When resolved, the update may trip the (user_id, artist_id) unique
    // constraint if another source already owns that artist — merge in that case.
    if (artist) {
      const res = await resolveOrMergeRow({
        supabase,
        userId,
        orphanId: row.id,
        name: row.lastfm_artist_name,
        artistId: artist.id,
        now,
      })
      if (res.error) {
        console.error(
          `[resolveLastFmArtistIds] Update failed for "${row.lastfm_artist_name}":`,
          res.error
        )
      } else {
        console.log(
          `[resolveLastFmArtistIds] resolved name="${row.lastfm_artist_name}" artist_id=${artist.id} spotifyId=${artist.spotifyId ?? "-"}${res.merged ? " (merged)" : ""}`
        )
      }
    } else {
      // No match — only bump the attempt timestamp; artist_id stays null and the
      // row is retried after the 7-day window.
      // A failed lookup is stamped so that it comes due again in a day, not a week; a row that fails
      // every time must not sit at the head of the queue unstamped.
      const stamp = failed.has(row.lastfm_artist_name) ? new Date(Date.now() - (RETRY_DAYS - TRANSIENT_RETRY_DAYS) * 86_400_000).toISOString() : now
      const { error: updateErr } = await supabase
        .from("listened_artists")
        .update({ id_resolution_attempted_at: stamp })
        .eq("id", row.id)

      if (updateErr) {
        console.error(
          `[resolveLastFmArtistIds] Timestamp update failed for "${row.lastfm_artist_name}":`,
          updateErr.message
        )
      }
    }
  }
}
