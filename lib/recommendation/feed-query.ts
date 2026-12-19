import { createServiceClient } from "@/lib/supabase/server"

export interface UnseenRecommendation {
  artist_id: string
  artist_data: unknown
  score: number
  why: unknown
  [key: string]: unknown
}

/**
 * Unrated, undismissed, unexpired recommendation_cache rows for `userId`, best first. This is the
 * queue the Feed's list is filled from; what the Feed shows is lib/recommendation/feed-list.ts.
 */
export async function getUnseenRecommendations(
  supabase: ReturnType<typeof createServiceClient>,
  userId: string,
  limit: number,
): Promise<UnseenRecommendation[]> {
  const { data, error } = await supabase
    .from("recommendation_cache")
    .select("artist_id, artist_data, score, why, source, seen_at, skip_at")
    .eq("user_id", userId)
    .is("seen_at", null)
    .is("skip_at", null) // defense in depth: a dismissed row never shows (#175 R4)
    .gt("expires_at", new Date().toISOString())
    .order("score", { ascending: false })
    .limit(limit)
  if (error) throw error
  return (data ?? []) as UnseenRecommendation[]
}
