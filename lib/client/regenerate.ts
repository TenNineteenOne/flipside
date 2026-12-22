import { NO_NEW_ARTISTS, type GenerateResult } from "@/lib/client/feed-generation"
import { FEED_SIZE } from "@/lib/feed/list"

type RegenChoice = "only" | "both"

/** What Regenerate does to the page; the Feed supplies each of these. */
export interface RegenerateDeps<A extends { id: string }> {
  requestMore(opts: { replace: true; lost?: string }): Promise<GenerateResult | null>
  /** The Feed is still mounted. */
  alive(): boolean
  /**
   * GET /api/recommendations: its playable artists, `builtAt` (X-Feed-Built-At: when the oldest unrated one was
   * written, null if unknown) and the server's `now` (X-Server-Now); null when it can't be read.
   */
  fetchList(): Promise<{ list: A[]; builtAt?: string | null; now?: string } | null>
  /** Milliseconds (Date.now). */
  clock?: () => number
  /** Ids on screen now (rated and unrated), and the rated ones among them. */
  shownIds(): string[]
  ratedIds(): string[]
  toast(message: string): void
  signIn(): void
  /** The list becomes `fresh` (rated cards leave the screen; they stay in History / Saved), and the poller carries on from it. */
  swap(fresh: A[]): void
  /**
   * Keep every card on screen and poll for the new batch: when it arrives it takes the unrated cards' place.
   * `seen`: ids the poller must not count as new; it stops once `target` are counted. `idle`: called if it stops
   * having found nothing new.
   */
  wait(seen: string[], target: number, idle?: () => void): void
  refresh(): void
  /** Update the Spotify playlist; with no ids, from the server's Feed. */
  sendPlaylist(ids?: string[]): void
}

const LOST_BOTH = "Lost the connection. Looking for your new Feed. Your playlist wasn't updated."
const NOT_FOUND = "Couldn't find your new Feed. Reload the page to look again."

/** A list stamped this much before the press (on the server's clock) is still the old one: covers the request's trip. */
const STAMP_SLACK_MS = 2000

/**
 * Regenerate: the server swaps the unrated queue for a fresh batch. Until it has set the old queue aside, GET still
 * returns the OLD queue: that list is provisional, so it is never swapped in, and the poller waits for ids it hasn't
 * seen. The answer says whether it was set aside (`replaced`). A dropped request (status 0) is not a failed one, but
 * its answer is gone: the list's stamp tells, the new Feed being stamped after the press (without a stamp: a list
 * with nothing new is the old queue).
 */
export function createRegenerate<A extends { id: string }>(d: RegenerateDeps<A>) {
  const clock = d.clock ?? Date.now
  /**
   * A lost request the poller found nothing for: the old-or-new call may have been wrong (a settle puts rows back with
   * their created_at; a build begun before the press stamps its rows earlier). Read once more: a list that differs
   * from the unrated cards on screen is the new Feed; else say so, rather than leave silence.
   */
  async function lookAgain() {
    const again = await d.fetchList()
    if (!d.alive()) return
    const rated = new Set(d.ratedIds())
    const unrated = new Set(d.shownIds().filter((id) => !rated.has(id)))
    const list = again?.list ?? []
    if (list.length && (list.length !== unrated.size || list.some((a) => !unrated.has(a.id)))) d.swap(list)
    else d.toast(NOT_FOUND)
  }
  return async function regenerate(requestChoice: RegenChoice): Promise<void> {
    const before = d.shownIds()
    const pressed = clock()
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
    const read = await d.fetchList()
    if (!d.alive()) return left()
    const list = read?.list ?? null
    const fresh = list ?? []
    const dropped = r.status === 0
    const known = new Set(before)
    const old = r.ok
      ? r.replaced === false // in flight with nothing set aside (count 0, no re-picked rows)
      : read?.builtAt && read.now
        ? Date.parse(read.builtAt) < pressed + (Date.parse(read.now) - clock()) - STAMP_SLACK_MS
        : fresh.every((a) => known.has(a.id))
    if (fresh.length === 0 || old) {
      const seen = dropped || old ? [...new Set([...before, ...fresh.map((a) => a.id)])] : d.ratedIds()
      d.wait(seen, seen.length + FEED_SIZE, dropped ? () => void lookAgain() : undefined)
    } else d.swap(fresh)
    // Not when the request was lost and the list can't be read either: offline, a refresh reloads the whole page to a blank one.
    if (r.ok || list) d.refresh()
    // The old queue is not the new Feed: the server's Feed is (the playlist route waits while it fills).
    if (requestChoice === "both" && r.ok) d.sendPlaylist(old ? undefined : [...fresh.map((a) => a.id), ...d.ratedIds()])
  }
}
