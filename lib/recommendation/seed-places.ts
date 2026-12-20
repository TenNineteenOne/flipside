/** Likes and saves keep about this share of the places history leaves (#246). */
const LIKES_SHARE = 0.4

export interface SeedGroups {
  /** Already limited to its half (#242). */
  history: string[]
  picks: string[]
  /** Liked and saved artists. */
  likes: string[]
  /** Artists from the genres the user chose: one place is always theirs. */
  genres: string[]
  /** Only for places every other group leaves empty. */
  filler: string[]
}

/**
 * Share a build's `cap` starting places (#245, #246). Places a group can't fill
 * go to picks and likes, then genres, then filler. Each group is taken in order.
 */
export function shareSeedPlaces(cap: number, groups: SeedGroups): string[] {
  const seen = new Set<string>()
  const fresh = (names: string[]) => names.filter((n) => !seen.has(n.toLowerCase()) && seen.add(n.toLowerCase()))
  const history = fresh(groups.history)
  // Before picks: an artist both picked and liked uses a like place, not one of each.
  const likes = fresh(groups.likes)
  const picks = fresh(groups.picks)
  const genres = fresh(groups.genres)
  const filler = fresh(groups.filler)

  const left = cap - history.length
  const open = left - Math.min(1, genres.length)
  const likePlaces = Math.min(likes.length, Math.max(Math.round(left * LIKES_SHARE), open - picks.length))
  const own = [...picks.slice(0, open - likePlaces), ...likes.slice(0, likePlaces)]
  return [...history, ...own, ...genres, ...filler].slice(0, cap)
}
