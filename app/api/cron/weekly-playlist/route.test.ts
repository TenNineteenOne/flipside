/** The weekly playlist job's time budget for the Feed top-up (#352). What it writes is in lib/feed-queue/feed-queue-edges.check.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const due = [{ id: "u1", fame_level: 2, flipside_playlist_id: "p1", playlist_artist_ids: [] }]
const query: Record<string, unknown> = {}
for (const m of ["select", "eq", "or", "order", "update", "in"]) query[m] = () => query
query.limit = async () => ({ data: due, error: null })
vi.mock("@/lib/auth", () => ({ safeAuth: vi.fn() }))
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => ({ from: () => query }) }))
vi.mock("@/lib/spotify/owner", () => ({ isPlaylistConfigured: () => true }))
vi.mock("@/lib/cooldown", () => ({ claimCooldown: async () => "claimed" }))
vi.mock("@/lib/playlist/assemble", () => ({ assemblePlaylist: async () => ({ ok: true }) }))
const finish = vi.fn(async () => ({ failed: false, fresh: false }))
vi.mock("@/lib/recommendation/refresh-feed", () => ({ buildFeed: async () => ({ finish }) }))
const feed = { filling: true, cards: Array.from({ length: 20 }), ids: [], unrated: [] }
vi.mock("@/lib/feed-queue", () => ({
  MIN_FRESH_CARDS: 5,
  FeedQueue: class {
    static changedSince = async () => new Set(["u1"])
    load = async () => feed
  },
}))

import { GET } from "./route"

const call = () => GET(new Request("https://flipside.test/api/cron/weekly-playlist", { headers: { authorization: "Bearer s3cret" } }))

beforeEach(() => {
  process.env.CRON_SECRET = "s3cret"
  vi.spyOn(console, "log").mockImplementation(() => {})
  finish.mockClear()
})
afterEach(() => vi.useRealTimers())

describe("GET /api/cron/weekly-playlist", () => {
  it("stops the Feed top-up inside maxDuration: it gets the run's remaining time, not forever", async () => {
    await call()
    expect(finish).toHaveBeenCalledTimes(1)
    const budget = (finish.mock.calls[0] as unknown as [number])[0]
    expect(budget).toBeGreaterThan(260_000)
    expect(budget).toBeLessThanOrEqual(270_000)
  })
})
