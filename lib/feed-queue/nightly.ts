/** The Feed queue's jobs over ALL users (see index.ts for one user's queue). */
import { readAllRows } from "@/lib/supabase/read-all-rows"
import type { createServiceClient } from "@/lib/supabase/server"

type ServiceClient = ReturnType<typeof createServiceClient>

const daysBefore = (now: Date, days: number) => new Date(now.getTime() - days * 86_400_000).toISOString()

/**
 * Expire unseen rows made more than 3 days ago, then delete rows expired for more than 30. Throws if expiring fails,
 * before anything is deleted. A failed delete is logged and deletes nothing: the rows to keep (dismissed ones, and met
 * ones with a verdict or a save, #219) are known only to rpc_prune_recommendation_cache (migration 0045).
 */
export async function expireAndPrune(supabase: ServiceClient, now: Date): Promise<{ expired: number; deleted: number }> {
  const { data: expired, error } = await supabase
    .from("recommendation_cache")
    .update({ expires_at: now.toISOString() })
    .is("seen_at", null)
    .lt("created_at", daysBefore(now, 3))
    // Only live rows: a new stamp every night would keep them forever younger than the 30 days below.
    .gt("expires_at", now.toISOString())
    .select("id")
  if (error) throw error

  const { data: deleted, error: pruneErr } = await supabase.rpc("rpc_prune_recommendation_cache", { p_cutoff: daysBefore(now, 30) })
  if (pruneErr) console.warn("[cron/recommendations] prune skipped (is migration 0045 applied?):", pruneErr.message)
  return { expired: expired.length, deleted: typeof deleted === "number" ? deleted : 0 }
}

/**
 * The artists on anyone's Feed list, then those waiting in anyone's queue; one can appear more than once. Either read
 * can fail alone: `data` then lacks its artists, and `errors` says so.
 */
export async function visibleArtistIds(supabase: ServiceClient, now: Date): Promise<{ data: string[]; errors: { message: string }[] }> {
  const [lists, waiting] = await Promise.all([
    readAllRows<{ id: string; feed_artist_ids: string[] }>(() =>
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
  ])
  return {
    data: [...lists.data.flatMap((u) => u.feed_artist_ids), ...waiting.data.flatMap((r) => r.artist_id ?? [])],
    errors: [lists.error, waiting.error].filter((e) => e !== null),
  }
}
