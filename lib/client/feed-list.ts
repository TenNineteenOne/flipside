import { createPoller } from "@/lib/client/poll"
import { NO_NEW_ARTISTS, QUEUE_KEPT, type GenerateResult } from "@/lib/client/feed-generation"
import { FEED_LOW, FEED_SIZE } from "@/lib/feed/list"

/** The shape needed from GET /api/recommendations (a CardArtist[], lib/cards/card-artist.ts) without coupling to it. */
export interface FeedRec {
  id: string
  topTracks?: ReadonlyArray<{ previewUrl: string | null }>
}

/** At least one track with a preview URL (confirm-previews.ts's rule, inlined so this stays client-safe). */
export function isPlayable(rec: FeedRec): boolean {
  const tracks = rec.topTracks
  return !!tracks && tracks.some((t) => t.previewUrl != null && t.previewUrl !== "")
}

const POLL_INTERVAL_MS = 2500
/** 20 s: the server writes the rest of a build in one go, and a single slow preview lookup can take 8 s to give up. */
const MAX_IDLE_POLLS = 8
/** A failed answer (expired session) counts for this many, so three of them stop the poller. */
const FAILED_POLL_COST = 3
const HARD_CEILING_MS = 60_000

const LOST_BOTH = "Lost the connection. Looking for your new Feed. Your playlist wasn't updated."
const NOT_FOUND = "Couldn't find your new Feed. Reload the page to look again."
const LATE = "Making a new Feed took too long, so yours is unchanged. Try again."
/** A list stamped this much before the press (on the server's clock) is still the old one: covers the request's trip. */
const STAMP_SLACK_MS = 2000

type RegenChoice = "only" | "both"

/** The page around a Regenerate; FeedClient supplies these on each press. */
export interface RegeneratePorts<A> {
  requestMore(opts: { replace: true; lost?: string }): Promise<GenerateResult | null>
  toast(message: string): void
  signIn(): void
  refresh(): void
  /** Update the Spotify playlist; with no ids, from the server's Feed. */
  sendPlaylist(ids?: string[]): void
  /** The list just became `fresh` (the React side: its first card, a fresh layout mount, focus). */
  swapped(fresh: A[]): void
}

export interface FeedListOpts<A> {
  /** The cards the page rendered. */
  initial: A[]
  /** The list is not full yet: a build may still be adding to it. */
  filling: boolean
  /** The cards on screen changed (FeedClient's React state). */
  onChange(cards: A[]): void
  /** The rated artists now. */
  rated(): { has(id: string): boolean; keys(): Iterable<string> }
  /** Override for tests; defaults to the global fetch at call time. */
  fetchImpl?: typeof fetch
  /** Milliseconds (Date.now). */
  clock?: () => number
}

/**
 * The Feed's list: the cards on screen, the one reader of GET /api/recommendations, the poller that brings the rest
 * of a build, and Regenerate's transitions (swap, wait, look again). Cards are never reordered: new ones go at the
 * end, except during a wait, when the first new cards take the unrated cards' place (the rated ones stay).
 *
 * Regenerate: the server swaps the unrated queue for a fresh batch. Until it has set the old queue aside, GET still
 * returns the OLD queue: that list is provisional, so it is never swapped in, and the poller waits for ids it hasn't
 * seen. The answer says whether it was set aside (`replaced`). A dropped request (status 0) is not a failed one, but
 * its answer is gone: the list's stamp tells, the new Feed being stamped after the press (without a stamp: a list
 * with nothing new is the old queue).
 */
export function createFeedList<A extends FeedRec>(o: FeedListOpts<A>) {
  const clock = o.clock ?? Date.now
  let cards = o.initial
  let alive = false

  /**
   * GET /api/recommendations: its playable cards, `builtAt` (X-Feed-Built-At: when the oldest unrated one was
   * written, null if unknown) and the server's `now` (X-Server-Now). Throws when the request itself failed.
   */
  async function read(): Promise<{ ok: false } | { ok: true; list: A[]; builtAt: string | null; now?: string }> {
    const res = await (o.fetchImpl ?? fetch)("/api/recommendations")
    if (!res.ok) return { ok: false }
    const data = (await res.json().catch(() => ({}))) as { recommendations?: A[] }
    const now = res.headers.get("X-Server-Now") ?? undefined
    return { ok: true, list: (data.recommendations ?? []).filter(isPlayable), builtAt: res.headers.get("X-Feed-Built-At"), now }
  }
  /** Regenerate's reads: null when the list can't be read. */
  const readList = () => read().then((r) => (r.ok ? r : null), () => null)

  function set(next: A[]) {
    cards = next
    o.onChange(next)
  }

  // This poller run is a wait (a Regenerate whose new list wasn't there yet: the old cards wait on screen for it).
  // Every run (re)sets it, so it never outlives its poller.
  let replacing = false
  /** Poller runs started: a look-again whose read outlived its run (a newer Regenerate) is dropped. */
  let runs = 0
  function append(fresh: A[]) {
    const replace = replacing
    replacing = false
    const rated = o.rated()
    const kept = replace ? cards.filter((a) => rated.has(a.id)) : cards
    const keptIds = new Set(kept.map((a) => a.id))
    const added = fresh.filter((a) => !keptIds.has(a.id))
    if (added.length || kept !== cards) set([...kept, ...added])
  }

  // The poller: the ids it has counted (`seen`); it stops once `target` are counted, after 8 idle polls, or at the
  // 60 s ceiling (after one final poll). Mechanics live in createPoller (lib/client/poll.ts).
  let seen = new Set(o.initial.map((a) => a.id))
  // A full list with enough left to rate does not grow, so there is nothing to poll for.
  let target = o.filling || o.initial.length < FEED_LOW ? FEED_SIZE : 0
  let idleCount = 0
  /** This run's onIdle, and the count it started from. */
  let idleWatch: { onIdle: () => void; from: number } | null = null
  const poller = createPoller({
    intervalMs: POLL_INTERVAL_MS,
    async check(isLive) {
      if (seen.size >= target) return true
      const r = await read()
      // A superseded (restart) or stopped run must not touch the shared counters or append.
      if (!isLive()) return false
      // A non-ok answer (e.g. 401 after the session expired) is an idle poll, not a free retry.
      if (!r.ok) return (idleCount += FAILED_POLL_COST) >= MAX_IDLE_POLLS
      const fresh = r.list.filter((a) => !seen.has(a.id))
      if (fresh.length === 0) return ++idleCount >= MAX_IDLE_POLLS
      idleCount = 0
      for (const a of fresh) seen.add(a.id)
      append(fresh)
      return seen.size >= target
    },
    onStop() {
      const w = idleWatch
      idleWatch = null
      if (w && seen.size === w.from) w.onIdle()
    },
  })

  /**
   * (Re)start the poller. `ids`: the list was replaced and the poller counts exactly these as shown (else a card
   * from the old list that the new batch brings back would be skipped). `target`: a whole Feed unless other cards
   * stay on screen; not higher, as a poll after the Feed is full could start the next list while this one is rated.
   * `replace`: a wait (its first new cards take the unrated cards' place). `onIdle`: called if this run stops having
   * found nothing new.
   */
  function poll(next: { ids?: string[]; target?: number; replace?: boolean; onIdle?: () => void } = {}) {
    runs++
    if (next.ids) seen = new Set(next.ids)
    replacing = next.replace ?? false
    target = next.target ?? FEED_SIZE
    idleWatch = next.onIdle ? { onIdle: next.onIdle, from: seen.size } : null
    idleCount = 0
    poller.start(Date.now() + HARD_CEILING_MS)
  }

  /** The list becomes `fresh` (rated cards leave the screen; they stay in History / Saved), and the poller carries on from it. */
  function swap(fresh: A[], p: RegeneratePorts<A>) {
    set(fresh)
    p.swapped(fresh)
    poll({ ids: fresh.map((a) => a.id) })
  }

  /**
   * A lost request the poller found nothing for: the old-or-new call may have been wrong (a settle puts rows back with
   * their created_at; a build begun before the press stamps its rows earlier). Read once more: a list that differs
   * from the unrated cards on screen is the new Feed; else say so, rather than leave silence.
   */
  async function lookAgain(p: RegeneratePorts<A>) {
    const run = runs
    const again = await readList()
    if (!alive || run !== runs) return
    const list = again?.list ?? []
    if (differs(list)) swap(list, p)
    else p.toast(NOT_FOUND)
  }

  /** `list` is not just the unrated cards on screen now. */
  function differs(list: A[]) {
    const rated = o.rated()
    const unrated = new Set(cards.filter((a) => !rated.has(a.id)).map((a) => a.id))
    return list.length > 0 && (list.length !== unrated.size || list.some((a) => !unrated.has(a.id)))
  }

  async function regenerate(choice: RegenChoice, p: RegeneratePorts<A>): Promise<void> {
    const before = cards.map((a) => a.id)
    const pressed = clock()
    const r = await p.requestMore({ replace: true, lost: choice === "both" ? LOST_BOTH : undefined })
    // Left the Feed meanwhile (during the request or the list read): the playlist part of the choice still holds.
    const left = () => {
      if (choice === "both" && r?.ok) p.sendPlaylist()
    }
    if (r === null) return
    if (!alive) return left()
    if (r.kind === "unauthorized") return p.signIn()
    // Nothing new: the server kept the old queue, so keep what is on screen too, rated cards included.
    // A kept queue can still report pending (its aborted run had picks), so X-Feed-Kept wins over "in-flight".
    // Count 0 with the old queue set aside (re-picked rows only) is a new Feed: read it like a finished run.
    if (r.kept || (r.kind === "empty" && !r.replaced)) {
      const said = r.kept ? QUEUE_KEPT : NO_NEW_ARTISTS
      p.toast(choice === "both" ? `${said} Your playlist wasn't updated.` : said)
      return
    }
    if (!r.ok && r.status !== 0) return
    const got = await readList()
    if (!alive) return left()
    const fresh = got?.list ?? []
    const dropped = r.status === 0
    const known = new Set(before)
    // A blocking part past its deadline appends instead and keeps the old queue (count > 0, X-Feed-Replaced: false).
    // Its artists join the list only where it has room: none, and nothing on screen would change.
    if (r.kind === "ready" && r.replaced === false && !differs(fresh)) {
      p.toast(choice === "both" ? `${LATE} Your playlist wasn't updated.` : LATE)
      return
    }
    const old = r.ok
      ? r.replaced === false && r.kind !== "ready" // in flight with nothing set aside (count 0, no re-picked rows)
      : got?.builtAt && got.now
        ? Date.parse(got.builtAt) < pressed + (Date.parse(got.now) - clock()) - STAMP_SLACK_MS
        : fresh.every((a) => known.has(a.id))
    const ratedIds = () => [...o.rated().keys()]
    if (fresh.length === 0 || old) {
      // Wait: every card stays on screen; the poller's first new cards take the unrated cards' place.
      const ids = dropped || old ? [...new Set([...before, ...fresh.map((a) => a.id)])] : ratedIds()
      poll({ ids, target: ids.length + FEED_SIZE, replace: true, onIdle: dropped ? () => void lookAgain(p) : undefined })
    } else swap(fresh, p)
    // Not when the request was lost and the list can't be read either: offline, a refresh reloads the whole page to a blank one.
    if (r.ok || got) p.refresh()
    // The old queue is not the new Feed: the server's Feed is (the playlist route waits while it fills).
    if (choice === "both" && r.ok) p.sendPlaylist(old ? undefined : [...fresh.map((a) => a.id), ...ratedIds()])
  }

  return {
    /** Mount: the poller starts if the list isn't full. */
    start() {
      alive = true
      if (seen.size < target) poll({ target })
    },
    /** Unmount: the poller stops, and a Regenerate still in flight leaves the page alone. */
    stop() {
      alive = false
      poller.stop()
    },
    /** A top-up wrote cards: poll for them, up to a whole Feed. */
    fill: () => poll(),
    /** Regenerate (the dialog's choice): swap in the fresh batch, or wait for it with every card on screen. */
    regenerate,
  }
}

export type FeedList<A extends FeedRec> = ReturnType<typeof createFeedList<A>>
