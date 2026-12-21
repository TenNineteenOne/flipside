/** The writer's rules inside one run that no recorded build reaches (#288). The rest is in the `*.check.ts` files. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createRouteFakeDb, type Row } from "@/lib/api/__fixtures__/route-fake-db"
import type { ScoredArtist } from "@/lib/recommendation/types"
import { QueueWriter } from "./writer"

const NOW = "2026-12-01T00:00:00.000Z"
const item = (id: string, score = 0.5, from = "x") =>
  ({ artist: { id, name: id }, score, why: { sourceArtists: [from], genres: [], friendBoost: [] }, source: "test" }) as unknown as ScoredArtist
const open = (rows: Row[] = []) => {
  const db = createRouteFakeDb({ recommendation_cache: rows })
  const writes = () => db.log.filter((l) => l.table === "recommendation_cache" && l.op !== "select")
  return { db, writes, writer: new QueueWriter(db.client, "u1", "test") }
}
const queued = (artist_id: string, over: Row = {}): Row => ({ user_id: "u1", artist_id, score: 0.1, seen_at: null, skip_at: null, ...over })

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(NOW) })
  vi.spyOn(console, "log").mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("QueueWriter", () => {
  it("an artist that comes twice gets one row: the best score, and the first of two equal ones", async () => {
    const { db, writer } = open()
    expect(await writer.write([item("a", 0.2, "low"), item("a", 0.6, "best"), item("a", 0.6, "later"), item("a", 0.4, "mid")])).toBe(1)
    expect(db.tables.recommendation_cache.map((r) => [r.artist_id, r.score, r.why.sourceArtists])).toEqual([["a", 0.6, ["best"]]])
  })

  it("an artist this run inserted or re-wrote is not written again", async () => {
    const { writer, writes } = open([queued("waiting")])
    expect(await writer.write([item("new"), item("waiting")])).toBe(1)
    expect([writer.has("new"), writer.has("waiting"), writer.requeued, writes().length]).toEqual([true, true, 1, 2])
    expect(await writer.write([item("new", 0.9), item("waiting", 0.9)])).toBe(0)
    expect([writer.requeued, writes().length]).toEqual([1, 2])
  })

  it("a dismissed artist is left alone, however long ago it was met", async () => {
    const { writer, writes } = open([queued("dismissed", { seen_at: "2026-01-01T00:00:00.000Z", skip_at: "2026-01-01T00:00:00.000Z" })])
    expect(await writer.write([item("dismissed")])).toBe(0)
    expect(writes()).toEqual([])
  })

  it("an insert names neither seen_at nor skip_at, so it can't undo a rating given since the read", async () => {
    const { writer, writes } = open()
    await writer.write([item("a")])
    const [row] = writes()[0].payload as Row[]
    expect(row).not.toHaveProperty("seen_at")
    expect(row).not.toHaveProperty("skip_at")
  })

  it("every row carries the time the writer was opened, not the time of the write", async () => {
    const { db, writer } = open()
    vi.advanceTimersByTime(5000)
    await writer.write([item("a")])
    expect(db.tables.recommendation_cache[0]).toMatchObject({ created_at: NOW, expires_at: "2026-12-31T00:00:00.000Z" })
  })

  it("artists whose insert failed are not remembered: a later write in the run may try them again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const fail: Record<string, string> = { recommendation_cache: "upsert" }
    const writer = new QueueWriter(createRouteFakeDb({}, fail).client, "u1", "test")
    expect([await writer.write([item("a")]), writer.failed, writer.has("a")]).toEqual([0, true, false])
    delete fail.recommendation_cache
    expect(await writer.write([item("a")])).toBe(1)
  })

  it.each([
    ["select", "[engine] cooldown_read_error source=test err=fake recommendation_cache select failed"],
    ["upsert", "[engine] upsert_error source=test err=fake recommendation_cache upsert failed"],
    ["update", "[engine] rewrite_error source=test err=fake recommendation_cache update failed"],
  ])("a failed %s is logged and marks the run failed", async (op, line) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const db = createRouteFakeDb({ recommendation_cache: [queued("waiting")] }, { recommendation_cache: op })
    const writer = new QueueWriter(db.client, "u1", "test")
    await writer.write([item("new"), item("waiting")])
    expect([log.mock.calls, writer.failed]).toEqual([[[line]], true])
  })

  it("requeued adds up over the writes of a run", async () => {
    const { writer } = open([queued("a"), queued("b"), queued("c")])
    await writer.write([item("a"), item("b")])
    await writer.write([item("c")])
    expect(writer.requeued).toBe(3)
    expect(console.log).toHaveBeenLastCalledWith("[engine] rewritten source=test resurfaced=0 requeued=1")
  })
})
