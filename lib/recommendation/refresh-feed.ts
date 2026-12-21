import type { ServiceClient } from "@/lib/api/with-authed-route"
import { extractArtistColor } from "@/lib/colour-extraction"
import { fillArtistPictures } from "@/lib/feed/artist-pictures"
import type { Artist } from "@/lib/music-provider/types"
import { buildRecommendations } from "@/lib/recommendation/engine"
import { resetFeedList } from "@/lib/recommendation/feed-list"
import { FEED_PLAY_THRESHOLD } from "@/lib/recommendation/types"
import { fameToEngine } from "@/lib/settings/fame"

// Newest unseen rows the post-response colour pass decorates. The queue-full
// gate caps the live queue near 60, so this only bounds pathological cases.
const COLOR_PASS_LIMIT = 150

/** Run an array of async tasks with a maximum concurrency of `limit`. */
async function pLimit<T>(
  tasks: (() => Promise<T>)[],
  limit: number
): Promise<T[]> {
  const results: T[] = []
  let index = 0

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (index < tasks.length) {
      const i = index++
      try {
        results[i] = await tasks[i]()
      } catch (err) {
        console.error(`[pLimit] task ${i} failed:`, err instanceof Error ? err.message : err)
      }
    }
  })

  await Promise.all(workers)
  return results
}

type CachedRec = { artist_id: string; artist_data: unknown }

async function runColorExtraction(
  supabase: ServiceClient,
  userId: string,
  cachedRecs: CachedRec[],
  artistIds: string[]
): Promise<void> {
  const pictures = await fillArtistPictures(supabase, artistIds)
  const { data: cacheRows, error: colorReadErr } = await supabase
    .from("artists")
    .select("id, artist_color")
    .in("id", artistIds)

  // An unreadable colour map would make every row "need colour" and refetch
  // every image; skip this pass instead (missing colours fall back to a hue).
  if (colorReadErr) {
    console.error(`[generate] color-read-fail err=${colorReadErr.message}`)
    return
  }

  const colorMap = new Map<string, string | null>()
  for (const row of cacheRows ?? []) {
    colorMap.set(row.id, row.artist_color ?? null)
  }

  const needsColor = cachedRecs.filter((r) => {
    const c = colorMap.get(r.artist_id)
    return !c || c.toLowerCase() === "#8b5cf6"
  })

  if (needsColor.length > 0) {
    const colorTasks = needsColor.map((r) => async () => {
      const artistData = r.artist_data as Artist | null
      const imageUrl = pictures.get(r.artist_id) ?? artistData?.imageUrl
      if (!imageUrl) return

      const color = await extractArtistColor(imageUrl)
      colorMap.set(r.artist_id, color)

      const { error: colorErr } = await supabase
        .from("artists")
        .update({ artist_color: color })
        .eq("id", r.artist_id)

      if (colorErr) {
        console.error(`[generate] color-update-fail id=${r.artist_id} err=${colorErr.message}`)
      }
    })
    await pLimit(colorTasks, 5)
  }

  // Only rows whose stored colour differs: re-writing every unseen row each
  // generate was ~60 UPDATEs, each replacing artist_data with this pass's
  // snapshot (which can clobber a concurrent writeScored re-write).
  // shortcut: still a whole-object artist_data write for changed rows; a JSONB
  // merge would need an RPC — add one if the race shows up.
  await Promise.all(
    cachedRecs.map(async (r) => {
      const color = colorMap.get(r.artist_id)
      if (!color) return
      if ((r.artist_data as { artist_color?: string } | null)?.artist_color === color) return
      await supabase
        .from("recommendation_cache")
        .update({ artist_data: { ...(r.artist_data as object), artist_color: color } })
        .eq("user_id", userId)
        .eq("artist_id", r.artist_id)
    })
  )
}

/** Give the live queue's artists their pictures and cover colours. Never throws. */
export async function runColorPass(supabase: ServiceClient, userId: string): Promise<void> {
  const { data: cachedRecs } = await supabase
    .from("recommendation_cache")
    .select("artist_id, artist_data")
    .eq("user_id", userId)
    .is("seen_at", null)
    // Only the live queue: expired unseen rows can pile up to ~1000 per
    // user (F6), and `.in()` over all of them risks a 414 (#175 F-G).
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false })
    .limit(COLOR_PASS_LIMIT)
  if (!cachedRecs || cachedRecs.length === 0) return
  try {
    await runColorExtraction(supabase, userId, cachedRecs, cachedRecs.map((r) => r.artist_id))
  } catch (err) {
    console.error("[generate] decoration-task failed", err)
  }
}

/**
 * Take the unseen rows written before `genStart` off the Feed. They are expired, not deleted: a card may be open
 * on a screen, and rating or dismissing it must still find its row (the nightly prune deletes it after 30 days).
 * The next read starts a new Feed list; if `restoreOldQueue` follows, that list fills up from the old queue.
 * Returns the stamp `restoreOldQueue` needs.
 */
export async function dropOldQueue(supabase: ServiceClient, userId: string, genStart: number): Promise<string> {
  const now = new Date().toISOString()
  const { error } = await supabase
    .from("recommendation_cache")
    .update({ expires_at: now })
    .eq("user_id", userId)
    .is("seen_at", null)
    .is("skip_at", null)
    .gt("expires_at", now)
    .lt("created_at", new Date(genStart).toISOString())
  if (error) console.error("[generate] replace wipe failed", error.message)
  await resetFeedList(supabase, userId)
  return now
}

/** Fewer artists than this is a build that a Last.fm or iTunes outage cut short, not a new Feed or playlist. */
export const MIN_FRESH_CARDS = 5

/** Once a build has finished: did it leave enough new artists to stand as a Feed? */
export async function isFullBuild(supabase: ServiceClient, userId: string, genStart: number): Promise<boolean> {
  const { count, error } = await supabase
    .from("recommendation_cache")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .is("seen_at", null)
    .gte("created_at", new Date(genStart).toISOString())
  if (error) console.error(`[generate] build count failed err="${error.message}"`)
  return (count ?? 0) >= MIN_FRESH_CARDS
}

/** Undo `dropOldQueue`. The nightly job still expires these by age. */
export async function restoreOldQueue(supabase: ServiceClient, userId: string, droppedAt: string): Promise<void> {
  const { error } = await supabase
    .from("recommendation_cache")
    .update({ expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString() })
    .eq("user_id", userId)
    .is("seen_at", null)
    .is("skip_at", null)
    .eq("expires_at", droppedAt)
  if (error) console.error("[generate] queue restore failed", error.message)
}

/**
 * What the Feed's Regenerate does, start to finish, for a scheduled job. Nobody is waiting, so the old
 * queue goes only once the whole build is in. False: too little came back, and the old queue stays too.
 */
export async function regenerateFeed(supabase: ServiceClient, userId: string, fameLevel: number): Promise<boolean> {
  const { popularityCurve, undergroundMode } = fameToEngine(fameLevel)
  const genStart = Date.now()
  const { finish } = await buildRecommendations({ userId, playThreshold: FEED_PLAY_THRESHOLD, popularityCurve, undergroundMode })
  await finish()
  const fresh = await isFullBuild(supabase, userId, genStart)
  if (fresh) await dropOldQueue(supabase, userId, genStart)
  await runColorPass(supabase, userId)
  return fresh
}
