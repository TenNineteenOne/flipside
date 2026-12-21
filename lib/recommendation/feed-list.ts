// Old code (#288): only the parity check uses it, as its old side, until step 10. The app uses lib/feed-queue.
import type { createServiceClient } from "@/lib/supabase/server"
import type { CardArtist } from "@/lib/cards/card-artist"
import { interleave, isRenderableRow, loadFeedCards } from "@/lib/cards/feed-cards"
import { FEED_LOW, FEED_SIZE, nextFeedList } from "@/lib/feed/list"
import { getUnseenRecommendations, type UnseenRecommendation } from "@/lib/recommendation/feed-query"
import { UNDERGROUND_MAX_POPULARITY } from "@/lib/recommendation/types"
import { fameToEngine } from "@/lib/settings/fame"

type ServiceClient = ReturnType<typeof createServiceClient>

/** The unrated queue is capped near this; a list of 20 plus a reserve always fits. */
const QUEUE_READ = 60
const MAX_TRIES = 3

export interface Feed {
  /** The saved list, in order. */
  ids: string[]
  /** Every artist on it, rated or not: what the playlist is made from. */
  cards: CardArtist[]
  /** The ones still to rate: what the Feed shows. */
  unrated: CardArtist[]
  /** Fewer than FEED_SIZE artists so far: a build may still be adding some. */
  filling: boolean
}

const isUnrated = (r: UnseenRecommendation) => !r.seen_at && !r.skip_at

/** Stop 0 of "How famous?" hides unrated artists above the cap at once, not only in the next batch. */
function tooFamous(r: UnseenRecommendation): boolean {
  const pop = (r.artist_data as { popularity?: number } | null)?.popularity
  return isUnrated(r) && typeof pop === "number" && pop > UNDERGROUND_MAX_POPULARITY
}

/**
 * The user's current Feed, from the list saved in `users.feed_artist_ids`. Every reader (page, append
 * poll, playlist) goes through here, so they can't disagree. New artists join the list per
 * `nextFeedList`, and the changed list is saved before it is returned.
 *
 * `keep`: never start a new list, however few are unrated. The playlist button passes it, because the
 * old list is still on the user's screen.
 *
 * Listed artists are read whatever their `expires_at`: the 3-day expiry only clears the reserve.
 */
export async function loadFeed(supabase: ServiceClient, userId: string, { keep = false } = {}): Promise<Feed> {
  for (let attempt = 1; ; attempt++) {
    const [{ data: user, error: userErr }, queued] = await Promise.all([
      supabase.from("users").select("fame_level, feed_artist_ids").eq("id", userId).maybeSingle(),
      getUnseenRecommendations(supabase, userId, QUEUE_READ),
    ])
    // Never carry on without the saved list: a playlist would be made from other artists.
    if (userErr) throw new Error(`feed list read failed (is migration 0047 applied?): ${userErr.message}`)
    const saved = (user?.feed_artist_ids ?? null) as string[] | null

    let listed: UnseenRecommendation[] = []
    if (saved?.length) {
      const { data, error } = await supabase
        .from("recommendation_cache")
        .select("artist_id, artist_data, score, why, source, seen_at, skip_at")
        .eq("user_id", userId)
        .in("artist_id", saved)
      if (error) throw error
      listed = (data ?? []) as UnseenRecommendation[]
    }

    const capped = !!user && fameToEngine(user.fame_level).undergroundMode
    listed = listed.filter((r) => !(capped && tooFamous(r)))
    const alive = new Set(listed.map((r) => r.artist_id)) // a deleted artist must not hold a place
    const onList = new Set(saved)
    const reserve = queued.filter((r) => !onList.has(r.artist_id) && !(capped && tooFamous(r)))
    const rows = [...listed, ...reserve].filter(isRenderableRow)
    let partial = false // the preview cache could not be read: some cards are left out
    const cards = new Map((await loadFeedCards(supabase, rows, () => { partial = true })).map((c) => [c.id, c]))
    const unrated = new Set(rows.filter((r) => isUnrated(r) && cards.has(r.artist_id)).map((r) => r.artist_id))

    const pick = (ids: string[]) => ids.flatMap((id) => cards.get(id) ?? [])
    const ids = nextFeedList(
      (saved ?? []).filter((id) => alive.has(id)),
      reserve.map((r) => r.artist_id).filter((id) => cards.has(id)),
      (id) => unrated.has(id),
      (group) => interleave(pick(group)).map((c) => c.id),
      keep ? 0 : FEED_LOW,
    )
    // A partial read must not shorten the saved list: the left-out artists come back with the next good read.
    const changed = !partial && (ids.length !== (saved?.length ?? 0) || ids.some((id, i) => id !== saved![i]))
    // Another request may have changed the list meanwhile: then start over from theirs.
    if (changed && !(await saveList(supabase, userId, saved, ids)) && attempt < MAX_TRIES) continue
    const all = pick(ids)
    return { ids, cards: all, unrated: all.filter((c) => unrated.has(c.id)), filling: ids.length < FEED_SIZE }
  }
}

/** Save `next` only while the list is still `saved`. False: it wasn't. */
async function saveList(supabase: ServiceClient, userId: string, saved: string[] | null, next: string[]): Promise<boolean> {
  const write = supabase.from("users").update({ feed_artist_ids: next }).eq("id", userId)
  const { data, error } = await (saved ? write.eq("feed_artist_ids", `{${saved.join(",")}}`) : write.is("feed_artist_ids", null)).select("id")
  if (error) console.error(`[feed-list] save failed err="${error.message}"`)
  return !!error || (data?.length ?? 0) > 0
}

/** The next read starts a new list from whatever is queued then. */
export async function resetFeedList(supabase: ServiceClient, userId: string): Promise<void> {
  const { error } = await supabase.from("users").update({ feed_artist_ids: null }).eq("id", userId)
  if (error) console.error(`[feed-list] reset failed err="${error.message}"`)
}
