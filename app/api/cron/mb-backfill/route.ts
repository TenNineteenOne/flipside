/**
 * MusicBrainz backfill worker (#159).
 *
 * Stage 2 / #157 mints artists by NAME with no spotify_id (Spotify-free
 * generation). This worker lazily restores their external ids
 * (spotify_id / mbid) via MusicBrainz — WITHOUT calling
 * the Spotify API — so "open in Spotify" links and real images come back.
 *
 * Schedule: once daily (see vercel.json crons → /api/cron/mb-backfill). The
 * Vercel Hobby plan caps cron jobs at once/day (a more frequent expression fails
 * the build), and MusicBrainz's 1-req/s limit — not the cron cadence — is the
 * real throughput ceiling, so once/day with a large per-run batch is optimal.
 *
 * 🔴 SINGLE-PROCESS ONLY. The MB 1-req/s limiter in lib/music-provider/
 * musicbrainz.ts is per-process; running this on multiple instances would
 * violate MusicBrainz's anonymous rate limit. The cron drives exactly one
 * invocation at a time, and we cap the per-run batch so a single run can't run
 * long enough to overlap the next.
 *
 * 🔴 AUTH: /api/cron/* is excluded from middleware auth, so the CRON_SECRET
 * check in withCronRoute (lib/api/with-authed-route.ts) is the ONLY gate.
 */
import { lookupArtistExternalIds, lookupArtistMbid } from "@/lib/artist-identity/musicbrainz"
import { apiError } from "@/lib/errors"
import { withCronRoute } from "@/lib/api/with-authed-route"
import { readAllRows } from "@/lib/recommendation/exclusions"
import type { createServiceClient } from "@/lib/supabase/server"

// This worker is almost entirely I/O-wait on the 1-req/s MusicBrainz limiter, so
// allow the full Hobby/Fluid 300s function budget for a single daily run.
export const maxDuration = 300

// Per-run cap. The MB limiter is 1 req/s and each artist costs up to 2 MB calls
// (search + resolve), so ~120 artists ≈ ~240s of MB work — inside the 300s
// maxDuration with margin. At once/day this clears a sizeable backlog in one run
// while staying well under the Hobby compute budget (the time is mostly waiting
// on MB, not active CPU).
const BATCH_LIMIT = 120
/** No artist is started after this: a slow MusicBrainz costs about 20s for one, inside maxDuration. */
const START_BUDGET_MS = 240_000
/** An `.in()` list goes in the URL, and Supabase refuses one over 16 KB (about 400 uuids). */
const IN_CHUNK = 200

// Don't re-attempt an artist MB already failed to resolve more often than this.
const REATTEMPT_INTERVAL_DAYS = 14
// A transient MB failure (503 / timeout) is retried on the next daily run: the
// stamp is backdated so the row re-enters the queue after ~1 day, behind
// never-attempted rows (#175). Not left unstamped: a row that fails every time
// would otherwise sit at the head of the nulls-first queue forever.
const TRANSIENT_RETRY_DAYS = 1

// Postgres unique-violation SQLSTATE — surfaced by PostgREST/supabase-js as
// error.code on a conflicting update.
const PG_UNIQUE_VIOLATION = "23505"

interface ArtistRow {
  id: string
  name: string
  mbid: string | null
  mbid_attempted_at: string | null
}

type ServiceClient = ReturnType<typeof createServiceClient>

/**
 * Artists a user can see, most urgent first: on a saved Feed list or unseen in the cache, then
 * saved or liked. A failed read only costs its rows their place in the line.
 */
async function visibleArtistIds(supabase: ServiceClient, now: Date): Promise<string[][]> {
  const [lists, unseen, saved, liked] = await Promise.all([
    readAllRows<{ id: string; feed_artist_ids: string[] | null }>(() =>
      supabase.from("users").select("id, feed_artist_ids").not("feed_artist_ids", "is", null),
    ),
    readAllRows<{ id: string; artist_id: string | null }>(() =>
      supabase
        .from("recommendation_cache")
        .select("id, artist_id")
        .is("seen_at", null)
        .is("skip_at", null)
        .gt("expires_at", now.toISOString()),
    ),
    readAllRows<{ id: string; artist_id: string | null }>(() => supabase.from("saves").select("id, artist_id")),
    readAllRows<{ id: string; artist_id: string | null }>(() =>
      supabase.from("feedback").select("id, artist_id").eq("signal", "thumbs_up").is("deleted_at", null),
    ),
  ])
  for (const read of [lists, unseen, saved, liked]) {
    if (read.error) console.error(`[mb-backfill] priority read failed: ${read.error.message}`)
  }
  return [
    [...lists.data.flatMap((u) => u.feed_artist_ids ?? []), ...unseen.data.map((r) => r.artist_id)],
    [...saved.data, ...liked.data].map((r) => r.artist_id),
  ].map((ids) => [...new Set(ids.filter((id): id is string => !!id))])
}

/**
 * This run's artists: still without a spotify_id and either never attempted or attempted long
 * enough ago. Visible ones first; then never attempted, then the oldest retries.
 */
async function readQueue(supabase: ServiceClient, now: Date) {
  const cutoff = new Date(now)
  cutoff.setDate(cutoff.getDate() - REATTEMPT_INTERVAL_DAYS)
  const due = () =>
    supabase
      .from("artists")
      .select("id, name, mbid, mbid_attempted_at")
      .is("spotify_id", null)
      .or(`mbid_attempted_at.is.null,mbid_attempted_at.lt.${cutoff.toISOString()}`)
      // nulls-first → never-attempted artists first (matches the partial index from migration 0038).
      .order("mbid_attempted_at", { ascending: true, nullsFirst: true })
      .limit(BATCH_LIMIT)

  const queue = new Map<string, ArtistRow>()
  const add = (rows: ArtistRow[]) => {
    for (const row of rows) if (queue.size < BATCH_LIMIT) queue.set(row.id, row)
  }

  for (const ids of await visibleArtistIds(supabase, now)) {
    if (queue.size >= BATCH_LIMIT) break
    const reads = await Promise.all(
      Array.from({ length: Math.ceil(ids.length / IN_CHUNK) }, (_, i) =>
        due().in("id", ids.slice(i * IN_CHUNK, (i + 1) * IN_CHUNK)),
      ),
    )
    for (const read of reads) {
      if (read.error) console.error(`[mb-backfill] priority scan failed: ${read.error.message}`)
    }
    // Each chunk is ordered on its own; re-order the tier ("" puts never-attempted first).
    add(
      reads
        .flatMap((read) => (read.data ?? []) as ArtistRow[])
        .sort((a, b) => (a.mbid_attempted_at ?? "").localeCompare(b.mbid_attempted_at ?? "")),
    )
  }

  const { data, error } = await due()
  if (error) return { error, batch: [] }
  add((data ?? []) as ArtistRow[])
  return { error: null, batch: [...queue.values()] }
}

export const GET = withCronRoute("mb-backfill", async ({ supabase }) => {
  const started = Date.now()
  const { batch, error: queueErr } = await readQueue(supabase, new Date(started))

  if (queueErr) {
    console.error("[mb-backfill] Queue scan error:", queueErr.message)
    return apiError("An unexpected error occurred", 500)
  }

  const scanned = batch.length
  if (scanned === BATCH_LIMIT) {
    // Per-run cap hit — surface it so a backlog isn't a silent truncation.
    console.log(`[mb-backfill] per-run cap reached (${BATCH_LIMIT}); more artists remain for next run`)
  }

  let resolved = 0
  let conflicts = 0
  let attempted = 0
  let transient = 0

  // Serial loop — the MB limiter enforces 1 req/s across both calls per artist.
  for (const artist of batch) {
    if (Date.now() - started > START_BUDGET_MS) {
      console.log(`[mb-backfill] stopped early with ${batch.length - batch.indexOf(artist)} artists left`)
      break
    }
    const stampedAt = new Date().toISOString()
    const update: Record<string, string | null> = { mbid_attempted_at: stampedAt }
    const retrySoon = () => {
      transient++
      update.mbid_attempted_at = new Date(
        Date.now() - (REATTEMPT_INTERVAL_DAYS - TRANSIENT_RETRY_DAYS) * 86_400_000,
      ).toISOString()
    }

    try {
      // A row that already has a validated mbid reuses it (#175): re-searching
      // by name could land on a homonym and swap the row's identity evidence.
      let mbid = artist.mbid
      if (!mbid) {
        const found = await lookupArtistMbid(artist.name)
        if (!found.ok) retrySoon()
        else if (found.value) mbid = update.mbid = found.value
      }
      if (mbid) {
        const ext = await lookupArtistExternalIds(mbid)
        if (!ext.ok) {
          retrySoon() // keep the mbid we found; next run reuses it for url-rels
        } else {
          if (ext.value.spotifyId) update.spotify_id = ext.value.spotifyId
        }
      }

      const { error: updErr } = await supabase.from("artists").update(update).eq("id", artist.id)

      if (updErr) {
        // A unique conflict means another artists row already holds this mbid or
        // spotify_id — the name-only artist is really a duplicate of an existing
        // one. Only mbid and spotify_id are unique, so one of them caused it.
        // Don't discard a possibly-good spotify_id by dropping BOTH: recover as
        // much as we can. Try spotify_id-only first (it's the more valuable id),
        // then mbid-only, then stamp-only. `base` keeps the stamp. Log for a future merge pass (full
        // artist-merge is OUT OF SCOPE for #159).
        if (updErr.code === PG_UNIQUE_VIOLATION) {
          conflicts++
          const base = { ...update }
          delete base.spotify_id
          delete base.mbid

          const tryUpdate = async (extra: Record<string, string | null>) =>
            (await supabase.from("artists").update({ ...base, ...extra }).eq("id", artist.id)).error

          let recovered = false
          let keptSpotify = false

          if (update.spotify_id) {
            const e = await tryUpdate({ spotify_id: update.spotify_id })
            if (!e) {
              recovered = true
              keptSpotify = true
              if (update.mbid) {
                console.warn(
                  `[mb-backfill] mbid conflict artist=${artist.id} mbid=${update.mbid} (kept spotify_id; mbid needs merge)`,
                )
              }
            } else if (e.code !== PG_UNIQUE_VIOLATION) {
              console.error(`[mb-backfill] retry update failed artist=${artist.id}: ${e.message}`)
              continue
            }
          }

          if (!recovered && update.mbid) {
            const e = await tryUpdate({ mbid: update.mbid })
            if (!e) {
              recovered = true
              if (update.spotify_id) {
                console.warn(
                  `[mb-backfill] spotify_id conflict artist=${artist.id} spotify=${update.spotify_id} (kept mbid; spotify_id needs merge)`,
                )
              }
            } else if (e.code !== PG_UNIQUE_VIOLATION) {
              console.error(`[mb-backfill] retry update failed artist=${artist.id}: ${e.message}`)
              continue
            }
          }

          if (!recovered) {
            // Both spotify_id and mbid conflict — stamp only so
            // we still record attempted_at and don't re-queue the row instantly.
            const e = await tryUpdate({})
            if (e) {
              console.error(`[mb-backfill] stamp-only update failed artist=${artist.id}: ${e.message}`)
              continue
            }
            console.warn(
              `[mb-backfill] spotify_id + mbid both conflict artist=${artist.id} (stamp-only; needs merge)`,
            )
          }

          attempted++
          if (keptSpotify) resolved++
          continue
        }
        console.error(`[mb-backfill] update failed artist=${artist.id}: ${updErr.message}`)
        continue
      }

      attempted++
      if (update.spotify_id) resolved++
    } catch (err) {
      // lookupArtistMbid / lookupArtistExternalIds never throw, but guard the
      // DB calls so one bad row doesn't abort the whole run.
      console.error(
        `[mb-backfill] unexpected error artist=${artist.id}:`,
        err instanceof Error ? err.message : String(err),
      )
    }
  }

  console.log(
    `[mb-backfill] scanned=${scanned} resolved=${resolved} conflicts=${conflicts} attempted=${attempted} transient=${transient}`,
  )
  return Response.json({ scanned, resolved, conflicts, attempted, transient })
})
