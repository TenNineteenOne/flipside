/** The rows a pull writes are checked on the real database (ingest.check.ts); here: the name list in the read-back (#352). */
import { describe, expect, it, vi } from "vitest"
import { createFakeSupabase, parsePostgrestList } from "@/lib/recommendation/__fixtures__/fake-supabase"
import type { createServiceClient } from "@/lib/supabase/server"
import { saveListens } from "./ingest"

describe("saveListens read-back", () => {
  it("finds names holding , ( ) quotes and backslashes, so a second pull inserts nothing", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {})
    const db = createFakeSupabase({ listened_artists: [] })
    const client = db.client as unknown as ReturnType<typeof createServiceClient>
    const listens = ['Say "Hi", (Now)', "Back\\slash, (x)", 'Quote"Only', "Plain"].map((name) => ({ name, plays: 3 }))
    await saveListens(client, "u1", "lastfm", listens)
    db.queries.length = 0
    await saveListens(client, "u1", "lastfm", listens)
    expect(db.tables.listened_artists).toHaveLength(4)
    expect(db.queries.filter((q) => q.op === "insert")).toEqual([])
  })
})

/**
 * A fake whose updates take a moment and record the row ids they touch: two in flight on one row is how Postgres
 * deadlocked (last_seen_at and play_count writes on the same rows, side by side). `failFirst` fails that many updates.
 */
function slowUpdates(rows: number, failFirst = 0) {
  const db = createFakeSupabase({ listened_artists: Array.from({ length: rows }, (_, i) => ({ id: `r${i}`, user_id: "u1", lastfm_artist_name: `a${i}`, play_count: 3, last_seen_at: "2026-01-01" })) })
  const active = new Set<Set<string>>()
  let overlaps = 0
  let failures = failFirst
  const client = {
    from: (t: string) => {
      const q = db.client.from(t)
      const update = q.update
      q.update = (patch: Record<string, unknown>) => {
        update(patch)
        const ids = new Set<string>()
        const filter = q.filter
        q.filter = (c: string, op: string, list: string) => ((parsePostgrestList(list) ?? []).forEach((id) => ids.add(id)), filter(c, op, list))
        const then = q.then
        q.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
          if ([...active].some((other) => [...ids].some((id) => other.has(id)))) overlaps++
          active.add(ids)
          return new Promise((r) => setTimeout(r, 2))
            .then(() => (failures-- > 0 ? { error: { message: "deadlock detected" } } : new Promise((r) => then.call(q, r))))
            .finally(() => active.delete(ids))
            .then(res, rej)
        }
        return q
      }
      return q
    },
  }
  return { db, client: client as unknown as ReturnType<typeof createServiceClient>, overlaps: () => overlaps }
}

describe("saveListens writes", () => {
  const raised = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `a${i}`, plays: 9 }))

  it("never has two updates of one row in flight at once (Postgres deadlocked on last_seen_at beside play_count)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {})
    const { db, client, overlaps } = slowUpdates(1100)
    await saveListens(client, "u1", "lastfm", raised(1100))
    expect(overlaps()).toBe(0)
    expect(db.tables.listened_artists.every((r) => r.play_count === 9)).toBe(true)
  })

  it("a failed update is tried once more, so a passing deadlock does not lose the raise", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {})
    const err = vi.spyOn(console, "error").mockImplementation(() => {})
    const { db, client } = slowUpdates(300, 2)
    await saveListens(client, "u1", "lastfm", raised(300))
    expect(db.tables.listened_artists.every((r) => r.play_count === 9)).toBe(true)
    expect(err).not.toHaveBeenCalled()
  })
})
