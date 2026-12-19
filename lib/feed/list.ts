/** How many artists one Feed holds. At 3 songs each a playlist is at most 60, under Spotify's 100 per replace call. */
export const FEED_SIZE = 20
/** Fewer unrated artists than this and the Feed takes on new ones. */
export const FEED_LOW = 8

/**
 * The Feed's list after `fresh` artists (best first, none already listed) became available.
 * A list that is still filling takes them at its end. A full one is left alone, with its rated
 * artists, until fewer than FEED_LOW are still `waiting` for a rating: then those lead a new list.
 * `arrange` orders each group of newcomers. `low` 0 only fills the list, and never starts a new one.
 */
export function nextFeedList(
  list: string[],
  fresh: string[],
  waiting: (id: string) => boolean,
  arrange: (ids: string[]) => string[] = (ids) => ids,
  low: number = FEED_LOW,
): string[] {
  const room = Math.max(0, FEED_SIZE - list.length)
  const filled = [...list, ...arrange(fresh.slice(0, room))]
  const reserve = fresh.slice(room)
  const isFresh = new Set(fresh)
  const left = filled.filter((id) => isFresh.has(id) || waiting(id))
  if (reserve.length === 0 || left.length >= low) return filled
  return [...left, ...arrange(reserve.slice(0, FEED_SIZE - left.length))]
}
