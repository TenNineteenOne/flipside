/** What one build run writes to the Feed queue (see index.ts). */
import type { ScoredArtist } from "@/lib/recommendation/types"
import type { createServiceClient } from "@/lib/supabase/server"

const DAY_MS = 86_400_000
/** A met artist may come back after this. */
export const COOLDOWN_DAYS = 7
/** A row written at `now` leaves the queue then, unless the nightly job takes it first. */
export const expiryFrom = (now: Date) => new Date(now.getTime() + 30 * DAY_MS).toISOString()

type State = { seen_at: string | null; skip_at: string | null }

export class QueueWriter {
  private requeuedCount = 0
  private hasFailed = false
  /** One clock for the run: a replace tells the build's rows from older ones by created_at. */
  private readonly now = new Date()
  private readonly written = new Set<string>()

  constructor(
    private readonly supabase: ReturnType<typeof createServiceClient>,
    private readonly userId: string,
    private readonly source: string,
  ) {}

  /** Rows re-written so far that were already waiting (`write` does not count them as new). */
  get requeued(): number {
    return this.requeuedCount
  }

  /** Did a read or a write fail so far? */
  get failed(): boolean {
    return this.hasFailed
  }

  /** Did this run write the artist? */
  has(artistId: string): boolean {
    return this.written.has(artistId)
  }

  /**
   * Write confirmed artists, leaving out those in cooldown, dismissed, or written earlier in this run. Returns how
   * many are NEW to the Feed: inserts plus met rows that came back. A row that was already waiting is re-written, but
   * only adds to `requeued`, so a build that finds nothing new reads as empty.
   */
  async write(items: ScoredArtist[]): Promise<number> {
    // One row per artist (best score): Postgres rejects a whole upsert that names one conflict key twice (21000).
    const byId = new Map<string, ScoredArtist>()
    for (const item of items) {
      if (this.written.has(item.artist.id)) continue
      const dup = byId.get(item.artist.id)
      if (!dup || item.score > dup.score) byId.set(item.artist.id, item)
    }
    if (byId.size === 0) return 0

    const { data: known, error: readErr } = await this.supabase
      .from("recommendation_cache")
      .select("artist_id, seen_at, skip_at")
      .eq("user_id", this.userId)
      .in("artist_id", [...byId.keys()])
    // Without this read every item looks new, and could be written over a dismissal: write nothing (#175 F17).
    if (readErr) {
      console.error(`[engine] cooldown_read_error source=${this.source} err=${readErr.message}`)
      this.hasFailed = true
      return 0
    }
    const before = new Map<string, State>(known.map((r) => [r.artist_id, r]))

    const inserts: Record<string, unknown>[] = []
    const rewrites: { row: Record<string, unknown>; artistId: string; seenAt: string | null }[] = []
    for (const [artistId, item] of byId) {
      const prev = before.get(artistId)
      if (prev && !this.isEligibleForCooldown(prev)) continue
      const row = {
        user_id: this.userId,
        artist_id: artistId,
        artist_data: item.artist,
        score: item.score,
        why: item.why,
        source: item.source,
        expires_at: expiryFrom(this.now),
        // Also on a rewrite: the nightly job expires unseen rows by age (#175 F-C).
        created_at: this.now.toISOString(),
      }
      if (prev) rewrites.push({ row: { ...row, seen_at: null }, artistId, seenAt: prev.seen_at })
      else inserts.push(row) // carries no seen_at or skip_at, so it can't undo a rating
    }

    const inserted = await this.insert(inserts)
    const { resurfaced, requeued } = await this.rewrite(rewrites)
    this.requeuedCount += requeued
    if (resurfaced > 0 || requeued > 0) {
      console.log(`[engine] rewritten source=${this.source} resurfaced=${resurfaced} requeued=${requeued}`)
    }
    return inserted + resurfaced
  }

  /** A dismissal hides for good, a met row for 7 days. */
  private isEligibleForCooldown({ seen_at, skip_at }: State): boolean {
    if (skip_at) return false
    return !seen_at || this.now.getTime() - new Date(seen_at).getTime() >= COOLDOWN_DAYS * DAY_MS
  }

  private async insert(rows: Record<string, unknown>[]): Promise<number> {
    if (rows.length === 0) return 0
    const { error } = await this.supabase.from("recommendation_cache").upsert(rows, { onConflict: "user_id,artist_id" })
    if (error) {
      console.error(`[engine] upsert_error source=${this.source} err=${error.message}`)
      this.hasFailed = true
      return 0
    }
    for (const row of rows) this.written.add(row.artist_id as string)
    return rows.length
  }

  /**
   * One conditional UPDATE per row, never an upsert (#175 R4): it lands only while the row is still what we read, so a
   * rating or dismissal that came in between is never undone.
   */
  private async rewrite(rewrites: { row: Record<string, unknown>; artistId: string; seenAt: string | null }[]) {
    let resurfaced = 0
    let requeued = 0
    await Promise.all(
      rewrites.map(async ({ row, artistId, seenAt }) => {
        const q = this.supabase
          .from("recommendation_cache")
          .update(row)
          .eq("user_id", this.userId)
          .eq("artist_id", artistId)
          .is("skip_at", null)
        const { data, error } = await (seenAt ? q.eq("seen_at", seenAt) : q.is("seen_at", null)).select("artist_id")
        if (error) {
          console.error(`[engine] rewrite_error source=${this.source} err=${error.message}`)
          this.hasFailed = true
          return
        }
        if (data.length === 0) return // rated meanwhile
        this.written.add(artistId)
        if (seenAt) resurfaced++
        else requeued++
      }),
    )
    return { resurfaced, requeued }
  }
}
