/**
 * The Feed's card list across a Regenerate (framework-free; FeedClient binds `update` to its React state and calls
 * these from the poller's onAppend and Regenerate's swap / wait). Cards are never reordered: new ones go at the end,
 * except the first new cards after `wait`, which take the unrated cards' place (the rated ones stay).
 */
export function createFeedList<A extends { id: string }>(d: {
  update(next: (prev: A[]) => A[]): void
  /** The rated artists now. */
  rated(): { has(id: string): boolean }
}) {
  // A Regenerate whose new list wasn't there yet: the old cards wait on screen for it.
  let replacing = false
  return {
    /** The poller's new cards. */
    append(newRecs: A[]) {
      const replace = replacing
      replacing = false
      const rated = d.rated()
      d.update((prev) => {
        const kept = replace ? prev.filter((r) => rated.has(r.id)) : prev
        const seenIds = new Set(kept.map((r) => r.id))
        const deduped = newRecs.filter((r) => !seenIds.has(r.id))
        if (deduped.length === 0 && kept === prev) return prev
        return [...kept, ...deduped]
      })
    },
    /** The list becomes `fresh`. */
    swap(fresh: A[]) {
      replacing = false
      d.update(() => fresh)
    },
    /** Keep every card until the new batch arrives. */
    wait() {
      replacing = true
    },
  }
}
