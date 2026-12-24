/**
 * The Feed queue: the artists chosen for one user, with their state (recommendation_cache), and the Feed list
 * picked from it (users.feed_artist_ids). Terms are in CONTEXT.md. Every rule about those rows lives in this folder:
 * this file has the reads, the replacing and what the person does; writer.ts has a build's writes; nightly.ts has
 * the jobs over all users. Server only.
 *
 * The one writer outside it is the SQL function `rpc_record_feedback_v2` (migration 0036): it stores a Like, Pass or
 * Dismiss, marks the row met and credits the weekly challenge in one transaction over three tables.
 *
 * The results recorded in the `*.check.ts` files are the behaviour to keep.
 */
import "server-only"
import type { PostgrestError } from "@supabase/supabase-js"
import type { CardArtist } from "@/lib/cards/card-artist"
import { interleave, loadFeedCards } from "@/lib/cards/feed-cards"
import { FEED_LOW, FEED_SIZE, nextFeedList } from "@/lib/feed/list"
import { UNDERGROUND_MAX_POPULARITY } from "@/lib/recommendation/types"
import { fameToEngine } from "@/lib/settings/fame"
import { claimCooldown } from "@/lib/cooldown"
import { readAllRows, readIn } from "@/lib/supabase/list-read"
import type { createServiceClient } from "@/lib/supabase/server"
import { expiryFrom, QueueWriter } from "./writer"

export { COOLDOWN_DAYS } from "./writer"

type ServiceClient = ReturnType<typeof createServiceClient>

/** Fewer artists than this is a build that a Last.fm or iTunes outage cut short, not a new Feed or playlist. */
export const MIN_FRESH_CARDS = 5
/** This many live rows stop a normal build. */
const QUEUE_CAP = 60
/** The queue is capped near this; a list of 20 plus a reserve always fits. */
const QUEUE_READ = 60
/** Newest live rows `paint` colours. The cap keeps the queue near 60, so this only bounds odd cases. */
const PAINT_LIMIT = 150
const MAX_TRIES = 3
/** A build shows its first cards at once and adds the rest in the background; measured at 18 s on the live site. */
const BUILD_MS = 40_000

/**
 * Has `feedList` artists that `since` (a list made earlier, e.g. the playlist's) lacks? No saved list (a Feed being
 * replaced) counts as changed. Order alone does not.
 */
export function listChangedSince(feedList: readonly string[] | null | undefined, since: readonly string[] | null | undefined): boolean {
  const before = new Set(since)
  return !feedList || feedList.some((id) => !before.has(id))
}

/**
 * What a Feed build does to the queue already there (`FeedQueue.replacing`):
 * - "append": nothing; the new cards join it (Generate, the weekly playlist's top-up).
 * - "replace now": Regenerate. Someone is waiting, so the old queue is set aside as soon as the build wrote or
 *   re-queued something, before the background tiers; it settles once they are done (#285).
 * - "replace if full": the weekly Feed job. Nobody is waiting, so the old queue goes only once the whole build is in,
 *   and only if the new one fills the Feed.
 */
export type FeedBuildMode = "append" | "replace now" | "replace if full"

/** One build's replacement of the queue, begun once the build's blocking part is in. */
export interface Replacement {
  /** The old queue was set aside already: the Feed's list is the new one, even with no new card yet. */
  replaced: boolean
  /** Once the whole build is in. True: "replace if full" found the build full (the queue holds a fresh Feed). */
  settle(): Promise<boolean>
}

/** A build's claim on the build stamp. */
export interface BuildClaim {
  /** Take the stamp back to `at` (#285 F2: a failed weekly build is due again), unless another build stamped since. */
  release(at: Date): Promise<void>
}

export interface Feed {
  /** The saved list, in order. */
  ids: string[]
  /** Every artist on it, rated or not: what the playlist is made from. */
  cards: CardArtist[]
  /** The ones still to rate: what the Feed shows. */
  unrated: CardArtist[]
  /** Fewer than FEED_SIZE artists so far: a build may still be adding some. */
  filling: boolean
  /**
   * When the oldest card in `unrated` was written (a build stamps every row it writes, re-picked waiting rows
   * included); null with none. A Regenerate whose answer was lost compares it with the press (lib/client/feed-list.ts).
   */
  builtAt: string | null
  /** The preview cache could not be read: artists are missing from `cards`, so no playlist is made from it (#291). */
  partial?: true
}

/** All rows, or the ones read before the error. The caller must look at `error`. */
export type Rows<T> = Promise<{ data: T[]; error: { message: string } | null }>

/** A queue row as History shows it. */
export type MetRow = { artist_id: string; artist_data: unknown; score: number; why: unknown; seen_at: string; skip_at: string | null }
export type LiveRow = { artist_id: string; artist_data: unknown }
/** What History reads of a row's artist_data (lib/history/query.ts), so the baked previews stay in the database. */
const HISTORY_KEYS = ["id", "name", "genres", "imageUrl", "popularity", "artist_color"] as const

type QueueRow = { artist_id: string; artist_data: unknown; score: number; why: unknown; source: string; seen_at: string | null; skip_at: string | null; created_at: string }
const QUEUE_ROW = "artist_id, artist_data, score, why, source, seen_at, skip_at, created_at"

const isUnrated = (r: QueueRow) => !r.seen_at && !r.skip_at

/** Stop 0 of "How famous?" hides unrated artists above the cap at once, not only in the next batch. */
function tooFamous(r: QueueRow): boolean {
  const pop = (r.artist_data as { popularity?: number } | null)?.popularity
  return isUnrated(r) && typeof pop === "number" && pop > UNDERGROUND_MAX_POPULARITY
}
/** The rows `tooFamous` keeps, as a query filter. JSON sorts null and text below numbers, so those stay too. */
const NOT_TOO_FAMOUS = `artist_data->popularity.is.null,artist_data->popularity.lte.${UNDERGROUND_MAX_POPULARITY}`

export class FeedQueue {
  constructor(
    private readonly supabase: ServiceClient,
    private readonly userId: string,
  ) {}

  // ── Reads ──────────────────────────────────────────────────────────────────

  /**
   * The user's current Feed. Every reader (page, append poll, playlist) goes through here, so they can't disagree.
   * New artists join the list per `nextFeedList`, and the changed list is saved before it is returned.
   *
   * `keep`: never start a new list, however few are unrated. The playlist button passes it, because the old list is
   * still on the user's screen.
   *
   * Listed artists are read whatever their `expires_at`: expiry only clears the reserve. Throws on a failed read.
   */
  async load({ keep = false } = {}): Promise<Feed> {
    for (let attempt = 1; ; attempt++) {
      const [{ data: user, error: userErr }, best] = await Promise.all([
        this.supabase.from("users").select("fame_level, feed_artist_ids").eq("id", this.userId).maybeSingle(),
        this.waiting(),
      ])
      // Never carry on without the saved list: a playlist would be made from other artists.
      if (userErr) throw new Error(`feed list read failed (is migration 0047 applied?): ${userErr.message}`)
      const saved = (user?.feed_artist_ids ?? null) as string[] | null

      const capped = !!user && fameToEngine(user.fame_level).undergroundMode
      // Hidden rows may have filled the whole read, with ones that can be shown behind them.
      const queued = capped && best.length === QUEUE_READ ? await this.waiting(true) : best
      const listed = (saved?.length ? await this.listed(saved) : []).filter((r) => !(capped && tooFamous(r)))
      const alive = new Set(listed.map((r) => r.artist_id)) // a deleted artist must not hold a place
      const onList = new Set(saved)
      const reserve = queued.filter((r) => !onList.has(r.artist_id) && !(capped && tooFamous(r)))
      const rows = [...listed, ...reserve]
      let partial = false // the preview cache could not be read: some cards are left out
      const cards = new Map((await loadFeedCards(this.supabase, rows, () => { partial = true })).map((c) => [c.id, c]))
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
      if (changed && !(await this.saveList(saved, ids)) && attempt < MAX_TRIES) continue
      const all = pick(ids)
      const shown = all.filter((c) => unrated.has(c.id))
      // Only rated cards could be read: an empty Feed here would start a generation nobody asked for (#291).
      if (partial && !shown.length && rows.some((r) => isUnrated(r) && !cards.has(r.artist_id))) throw new Error("preview cache read failed, no artist left to rate")
      const onScreen = new Set(shown.map((c) => c.id))
      const built = rows.filter((r) => onScreen.has(r.artist_id)).map((r) => Date.parse(r.created_at))
      const builtAt = built.length ? new Date(Math.min(...built)).toISOString() : null
      return { ids, cards: all, unrated: shown, filling: ids.length < FEED_SIZE, builtAt, ...(partial ? { partial: true as const } : {}) }
    }
  }

  /** Is the queue too full for a normal build? `underground`: count only the cards "Underground only" shows (#285). */
  async isFull({ underground = false } = {}): Promise<{ full: boolean; error: PostgrestError | null }> {
    const live = this.supabase
      .from("recommendation_cache")
      .select("id", { count: "exact", head: true })
      .eq("user_id", this.userId)
      .is("seen_at", null)
      .gt("expires_at", new Date().toISOString())
    const { count, error } = await (underground ? live.or(NOT_TOO_FAMOUS) : live)
    return { full: (count ?? 0) >= QUEUE_CAP, error }
  }

  /**
   * What a replacing build must not swap for a cold start, from one read of the saved list. `live`: the person has a
   * Feed that `load()` would show: a saved list (its cards stay whatever their `expires_at`, rated or not) or a live
   * waiting row. `waiting`: an unrated card the Feed shows is waiting: a listed one not rated or dismissed (whatever its
   * expiry), or a live waiting row; unlike `live`, a list of only rated cards says no. Unknown (a failed read) counts as
   * yes for each: it is never a reason to swap it.
   */
  async queueState(): Promise<{ live: boolean; waiting: boolean }> {
    const now = new Date().toISOString()
    const unseen = () => this.supabase.from("recommendation_cache").select("id").eq("user_id", this.userId).is("seen_at", null)
    const found = ({ data, error }: { data: unknown[] | null; error: unknown }) => !!error || (data?.length ?? 0) > 0
    // A live waiting row answers yes to both, so it is asked alongside the saved list: most builds need one round trip.
    const [{ data: user, error: userErr }, liveWaiting] = await Promise.all([
      this.supabase.from("users").select("feed_artist_ids").eq("id", this.userId).maybeSingle(),
      unseen().is("skip_at", null).gt("expires_at", now).limit(1).then(found),
    ])
    if (userErr || liveWaiting) return { live: true, waiting: true }
    const listed = (user?.feed_artist_ids as string[] | null) ?? []
    if (listed.length) return { live: true, waiting: await unseen().is("skip_at", null).in("artist_id", listed).limit(1).then(found) }
    return { live: await unseen().gt("expires_at", now).limit(1).then(found), waiting: false }
  }

  /** Every artist the person rated, saved or dismissed, since `since` when given. */
  met(since?: Date): Rows<{ id: string; artist_id: string; seen_at: string }> {
    return readAllRows<{ id: string; artist_id: string; seen_at: string }>(() => {
      const q = this.supabase
        .from("recommendation_cache")
        .select("id, artist_id, seen_at")
        .eq("user_id", this.userId)
        .not("seen_at", "is", null)
      return since ? q.gte("seen_at", since.toISOString()) : q
    })
  }

  /** Every dismissed artist: hidden for good. */
  dismissed(): Rows<{ id: string; artist_id: string }> {
    return readAllRows<{ id: string; artist_id: string }>(() =>
      this.supabase.from("recommendation_cache").select("id, artist_id").eq("user_id", this.userId).not("skip_at", "is", null),
    )
  }

  /**
   * One page of met rows, latest first. Reads one row more than `limit`, so `hasMore` is exact. Throws.
   * `artist_data` holds only the keys History shows (HISTORY_KEYS), not the baked previews.
   */
  async metPage({ offset, limit }: { offset: number; limit: number }): Promise<{ rows: MetRow[]; hasMore: boolean }> {
    const { data, error } = await this.supabase
      .from("recommendation_cache")
      .select(`artist_id, ${HISTORY_KEYS.map((k) => `ad_${k}:artist_data->${k}`).join(", ")}, score, why, seen_at, skip_at`)
      .eq("user_id", this.userId)
      .not("seen_at", "is", null)
      .order("seen_at", { ascending: false })
      .range(offset, offset + limit)
    if (error) throw error
    const rows = (data as unknown as Record<string, unknown>[]).slice(0, limit).map((r) => {
      // A JSON path reads a missing key as null: leave it out, as the whole blob would have.
      const artist_data = Object.fromEntries(HISTORY_KEYS.flatMap((k) => (r[`ad_${k}`] == null ? [] : [[k, r[`ad_${k}`]]])))
      return { artist_id: r.artist_id, artist_data, score: r.score, why: r.why, seen_at: r.seen_at, skip_at: r.skip_at } as MetRow
    })
    return { rows, hasMore: data.length > limit }
  }

  // ── Builds ─────────────────────────────────────────────────────────────────

  /**
   * Stamp the start of a build unless one began within `windowMs` of `now`. Null: one did. Atomic (one conditional
   * update), and a database error fails open, as `claimCooldown`.
   */
  async claimBuild(windowMs: number, now: number = Date.now()): Promise<BuildClaim | null> {
    if ((await claimCooldown(this.supabase, this.userId, "last_generated_at", windowMs, now)) === "cooling") return null
    return {
      release: async (at) => {
        const { error } = await this.supabase
          .from("users")
          .update({ last_generated_at: at.toISOString() })
          .eq("id", this.userId)
          .eq("last_generated_at", new Date(now).toISOString())
        if (error) console.error(`[feed-queue] build stamp not released err="${error.message}"`)
      },
    }
  }

  /**
   * `load({ keep: true })`, waiting while a build that began under BUILD_MS ago may still be adding artists, so the
   * playlist gets the whole Feed, not its first three. Throws on a failed or partial read.
   * shortcut: "may still be adding" is a guess from the stamp's age; a build-finished stamp needs a migration.
   */
  async loadWhole(): Promise<Feed> {
    const { data, error } = await this.supabase.from("users").select("last_generated_at").eq("id", this.userId).maybeSingle()
    if (error) throw new Error(`build stamp read failed: ${error.message}`)
    const until = data?.last_generated_at ? Date.parse(data.last_generated_at) + BUILD_MS : 0
    for (;;) {
      const feed = await this.load({ keep: true })
      // Before the send route's "nothing new" answer, which would call a partial list up to date.
      if (feed.partial) throw new Error("feed read was partial")
      if (!feed.filling || Date.now() >= until) return feed
      await new Promise((r) => setTimeout(r, 1500))
    }
  }

  /** Of `users`, the ids whose saved Feed list changed since their `since` list (`listChangedSince`). Throws. */
  static async changedSince(supabase: ServiceClient, users: Array<{ id: string; since: string[] | null }>): Promise<Set<string>> {
    const { data, error } = await readIn<{ id: string; feed_artist_ids: string[] | null }>(() => supabase.from("users").select("id, feed_artist_ids"), "id", users.map((u) => u.id))
    if (error) throw new Error(`feed list read failed: ${error.message}`)
    const lists = new Map(data.map((r) => [r.id, r.feed_artist_ids]))
    return new Set(users.filter((u) => listChangedSince(lists.get(u.id), u.since)).map((u) => u.id))
  }

  /** What one build run writes through. Open it when the run starts writing: it fixes the run's clock. */
  writer(source: string): QueueWriter {
    return new QueueWriter(this.supabase, this.userId, source)
  }

  /**
   * The replacement a build that began at `since` makes in `mode` (`FeedBuildMode`), once its blocking part is in;
   * `wrote`: that part wrote or re-queued rows. Every row a build writes carries created_at >= `since`.
   * - "replace now" that wrote: the waiting rows written before `since` are set aside at once; `settle` brings them
   *   back if the whole build left under MIN_FRESH_CARDS artists, or they can't be counted.
   * - "replace now" that wrote nothing: `settle` sets the old queue aside if the rest wrote something, and settles the
   *   same way, so a reload does not bring the old cards back.
   * - "replace if full": `settle` replaces only if the whole build left MIN_FRESH_CARDS.
   * Neither late replacement happens if another build began since (Regenerate, Generate): it set the old queue aside
   * and the person may be looking at its list, so the new rows join it and the list is not reset.
   *
   * Set aside means expired, not deleted: a card may be open on a screen, and rating it must still find its row. The
   * next `load` starts a new list, which fills up from the old queue if that came back.
   */
  async replacing(mode: FeedBuildMode, since: number, wrote: boolean): Promise<Replacement> {
    if (mode === "replace now" && wrote) {
      const set = await this.setAside(since)
      return { replaced: true, settle: async () => (await set.settle(), false) }
    }
    return {
      replaced: false,
      settle: async () => {
        if (mode === "append") return false
        const full = await this.isFullBuild(since, mode === "replace now" ? 1 : MIN_FRESH_CARDS)
        if (full && !(await this.builtSince(since))) {
          const set = await this.setAside(since)
          // A late Regenerate settles as tier 1's would have; "replace if full" has just counted a full Feed.
          if (mode === "replace now") await set.settle()
        }
        return mode === "replace if full" && full
      },
    }
  }

  /** Set the waiting rows written before `since` aside now; `settle` restores them if the build left too few. */
  private async setAside(since: number): Promise<{ settle(): Promise<void> }> {
    const stamp = new Date().toISOString()
    const { error } = await this.supabase
      .from("recommendation_cache")
      .update({ expires_at: stamp })
      .eq("user_id", this.userId)
      .is("seen_at", null)
      .is("skip_at", null)
      .gt("expires_at", stamp)
      .lt("created_at", new Date(since).toISOString())
    if (error) console.error("[generate] replace wipe failed", error.message)
    await this.resetList()
    return {
      settle: async () => {
        if (!(await this.isFullBuild(since))) await this.restore(stamp)
      },
    }
  }

  /** Did a build stamp the user after `since`? A failed read says no, as the job did before. */
  private async builtSince(since: number): Promise<boolean> {
    const { data } = await this.supabase.from("users").select("last_generated_at").eq("id", this.userId).maybeSingle()
    return !!data?.last_generated_at && Date.parse(data.last_generated_at) > since
  }

  /**
   * Store cover colours on the live rows. `coloursFor` gets the rows and answers artist id → colour; an artist it
   * leaves out stays as it is. Never throws; a failed read of the rows is returned.
   * shortcut: writes the whole artist_data back, so it can undo a rewrite made meanwhile; a JSONB merge needs an RPC.
   */
  async paint(coloursFor: (rows: LiveRow[]) => Promise<Map<string, string | null>>): Promise<PostgrestError | null> {
    const { data, error } = await this.supabase
      .from("recommendation_cache")
      .select("artist_id, artist_data")
      .eq("user_id", this.userId)
      .is("seen_at", null)
      .gt("expires_at", new Date().toISOString())
      .order("created_at", { ascending: false })
      .limit(PAINT_LIMIT)
    if (error) return error
    const rows = data as LiveRow[]
    if (rows.length === 0) return null
    try {
      const colours = await coloursFor(rows)
      await Promise.all(
        rows.map(async (r) => {
          const color = colours.get(r.artist_id)
          if (!color || (r.artist_data as { artist_color?: string } | null)?.artist_color === color) return
          const { error: writeErr } = await this.supabase
            .from("recommendation_cache")
            .update({ artist_data: { ...(r.artist_data as object), artist_color: color } })
            .eq("user_id", this.userId)
            .eq("artist_id", r.artist_id)
          if (writeErr) console.error(`[feed-queue] colour write failed id=${r.artist_id} err=${writeErr.message}`)
        }),
      )
    } catch (err) {
      console.error("[generate] decoration-task failed", err)
    }
    return null
  }

  // ── What the person does ───────────────────────────────────────────────────

  /** A Save marks its card met. (A Like, Pass or Dismiss does it in `rpc_record_feedback_v2`.) */
  async markSeen(artistId: string): Promise<void> {
    const { error } = await this.supabase
      .from("recommendation_cache")
      .update({ seen_at: new Date().toISOString() })
      .eq("user_id", this.userId)
      .eq("artist_id", artistId)
    if (error) console.error(`[saves] seen_at err=${error.message}`)
  }

  /** Undo a Dismiss. Null when done, else which half failed. */
  async returnToFeed(artistId: string): Promise<{ step: "stamp" | "clear-rpc"; error: PostgrestError } | null> {
    // The RPC keeps the row's old created_at / expires_at, so the nightly job would expire the returned card: stamp
    // both like a build does. First, so a failure changes nothing.
    const now = new Date()
    const { error: stampErr } = await this.supabase
      .from("recommendation_cache")
      .update({ created_at: now.toISOString(), expires_at: expiryFrom(now) })
      .eq("user_id", this.userId)
      .eq("artist_id", artistId)
    if (stampErr) return { step: "stamp", error: stampErr }
    const { error } = await this.supabase.rpc("rpc_clear_dismiss_v2", { p_user_id: this.userId, p_artist_id: artistId })
    return error && { step: "clear-rpc", error }
  }

  /**
   * Clear skip_at alone: seen_at stays, so a rated card does not return to the Feed. Only a mark set at or before
   * `cutoff` goes: a newer Dismiss (another device) stays. Null when done.
   * shortcut: `cutoff` is the app's clock against the database's now(), so a skew of seconds can leave an old mark; upgrade with a SQL function.
   */
  async clearDismissMark(artistId: string, cutoff: string): Promise<PostgrestError | null> {
    const { error } = await this.supabase
      .from("recommendation_cache")
      .update({ skip_at: null })
      .eq("user_id", this.userId)
      .eq("artist_id", artistId)
      .lte("skip_at", cutoff)
    return error
  }

  // ── Inside ─────────────────────────────────────────────────────────────────

  /** Unrated, undismissed, unexpired rows, best first: what the list is filled from. `underground` as in `isFull`. */
  private async waiting(underground = false): Promise<QueueRow[]> {
    const rows = this.supabase
      .from("recommendation_cache")
      .select(QUEUE_ROW)
      .eq("user_id", this.userId)
      .is("seen_at", null)
      .is("skip_at", null) // defense in depth: a dismissed row never shows (#175 R4)
      .gt("expires_at", new Date().toISOString())
    const { data, error } = await (underground ? rows.or(NOT_TOO_FAMOUS) : rows).order("score", { ascending: false }).limit(QUEUE_READ)
    if (error) throw error
    return data
  }

  private async listed(ids: string[]): Promise<QueueRow[]> {
    const { data, error } = await this.supabase.from("recommendation_cache").select(QUEUE_ROW).eq("user_id", this.userId).in("artist_id", ids)
    if (error) throw error
    return data
  }

  /** Save `next` only while the list is still `saved`. False: it wasn't. */
  private async saveList(saved: string[] | null, next: string[]): Promise<boolean> {
    const write = this.supabase.from("users").update({ feed_artist_ids: next }).eq("id", this.userId)
    const { data, error } = await (saved ? write.eq("feed_artist_ids", `{${saved.join(",")}}`) : write.is("feed_artist_ids", null)).select("id")
    if (error) console.error(`[feed-list] save failed err="${error.message}"`)
    return !!error || (data?.length ?? 0) > 0
  }

  /** The next `load` starts a new list from whatever is queued then. */
  private async resetList(): Promise<void> {
    const { error } = await this.supabase.from("users").update({ feed_artist_ids: null }).eq("id", this.userId)
    if (error) console.error(`[feed-list] reset failed err="${error.message}"`)
  }

  /** Did the build that began at `since` leave `min` unseen artists (enough to stand as a Feed)? Unknown counts as no. */
  private async isFullBuild(since: number, min = MIN_FRESH_CARDS): Promise<boolean> {
    const { count, error } = await this.supabase
      .from("recommendation_cache")
      .select("id", { count: "exact", head: true })
      .eq("user_id", this.userId)
      .is("seen_at", null)
      .gte("created_at", new Date(since).toISOString())
    if (error) console.error(`[generate] build count failed err="${error.message}"`)
    return (count ?? 0) >= min
  }

  /** Bring back the rows set aside with `stamp`. The nightly job still expires them by age. */
  private async restore(stamp: string): Promise<void> {
    const { error } = await this.supabase
      .from("recommendation_cache")
      .update({ expires_at: expiryFrom(new Date()) })
      .eq("user_id", this.userId)
      .is("seen_at", null)
      .is("skip_at", null)
      .eq("expires_at", stamp)
    if (error) console.error("[generate] queue restore failed", error.message)
  }
}
