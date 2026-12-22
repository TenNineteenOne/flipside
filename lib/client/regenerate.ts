import { NO_NEW_ARTISTS, type GenerateResult } from "@/lib/client/feed-generation"
import { FEED_SIZE } from "@/lib/feed/list"

type RegenChoice = "only" | "both"

/** What Regenerate does to the page; the Feed supplies each of these. */
export interface RegenerateDeps<A extends { id: string }> {
  requestMore(opts: { replace: true; lost?: string }): Promise<GenerateResult | null>
  /** The Feed is still mounted. */
  alive(): boolean
  /** The playable artists of GET /api/recommendations; null when it can't be read. */
  fetchList(): Promise<A[] | null>
  /** Ids on screen now (rated and unrated), and the rated ones among them. */
  shownIds(): string[]
  ratedIds(): string[]
  toast(message: string): void
  signIn(): void
  /** The list becomes `fresh` (rated cards leave the screen; they stay in History / Saved), and the poller carries on from it. */
  swap(fresh: A[]): void
  /**
   * Keep every card on screen and poll for the new batch: when it arrives it takes the unrated cards' place.
   * `seen`: ids the poller must not count as new; it stops once `target` are counted.
   */
  wait(seen: string[], target: number): void
  refresh(): void
  /** Update the Spotify playlist; with no ids, from the server's Feed. */
  sendPlaylist(ids?: string[]): void
}

const LOST_BOTH = "Lost the connection. Looking for your new Feed. Your playlist wasn't updated."

/**
 * Regenerate: the server swaps the unrated queue for a fresh batch. A dropped request (status 0) is not a
 * failed one, but the server may still be building, and until it has written something GET still returns the
 * OLD queue: that list is provisional, so it is never swapped in, and the poller waits for ids it hasn't seen.
 */
export function createRegenerate<A extends { id: string }>(d: RegenerateDeps<A>) {
  return async function regenerate(requestChoice: RegenChoice): Promise<void> {
    const before = d.shownIds()
    const r = await d.requestMore({ replace: true, lost: requestChoice === "both" ? LOST_BOTH : undefined })
    // Left the Feed meanwhile (during the request or the list read): the playlist part of the choice still holds.
    const left = () => {
      if (requestChoice === "both" && r?.ok) d.sendPlaylist()
    }
    if (r === null) return
    if (!d.alive()) return left()
    if (r.kind === "unauthorized") return d.signIn()
    // Nothing new: the server kept the old queue, so keep what is on screen too, rated cards included.
    if (r.kind === "empty") {
      d.toast(requestChoice === "both" ? `${NO_NEW_ARTISTS} Your playlist wasn't updated.` : NO_NEW_ARTISTS)
      return
    }
    if (!r.ok && r.status !== 0) return
    const list = await d.fetchList()
    if (!d.alive()) return left()
    const fresh = list ?? []
    const known = new Set(before)
    const rated = new Set(d.ratedIds())
    // In flight (nothing written yet, the build still running): the server has not set the old queue aside, so its
    // list is the old one. A dropped request's list is final only once the on-screen unrated cards (the ones the
    // build sets aside) are gone from it: until then it is the old queue, maybe with new rows beside it. Nothing new: the old queue too.
    // Provisional: wait for ids the poller hasn't seen.
    // shortcut: an on-screen card the build re-queued would keep the list provisional (the poller then brings the batch); the answer would need to name the set-aside ids.
    const setAside = (a: A) => known.has(a.id) && !rated.has(a.id)
    const provisional = r.kind === "in-flight" || (r.status === 0 && (fresh.every((a) => known.has(a.id)) || fresh.some(setAside)))
    if (fresh.length === 0 || provisional) {
      const seen = provisional ? [...new Set([...before, ...fresh.map((a) => a.id)])] : d.ratedIds()
      d.wait(seen, seen.length + FEED_SIZE)
    } else d.swap(fresh)
    // Not when the request was lost and the list can't be read either: offline, a refresh reloads the whole page to a blank one.
    if (r.ok || list) d.refresh()
    // A provisional list is not the new Feed: the server's Feed (the route waits while it fills) is.
    if (requestChoice === "both" && r.ok) d.sendPlaylist(provisional ? undefined : [...fresh.map((a) => a.id), ...d.ratedIds()])
  }
}
