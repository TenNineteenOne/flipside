/** The weekly playlist job's time budget for the Feed top-up (#352). What it writes is in lib/feed-queue/feed-queue-edges.check.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const due = [{ id: "u1", fame_level: 2, flipside_playlist_id: "p1", playlist_artist_ids: [] }]
const query: Record<string, unknown> = {}
const stamps: { at: string | null; order: string }[] = []
const order: string[] = []
for (const m of ["select", "eq", "or", "order", "in"]) query[m] = () => query
query.update = (patch: { playlist_requested_at?: string | null }) => {
  if (patch.playlist_requested_at !== undefined) stamps.push({ at: patch.playlist_requested_at, order: order.join(",") })
  return query
}
query.limit = async () => ({ data: due, error: null })
vi.mock("@/lib/auth", () => ({ safeAuth: vi.fn() }))
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => ({ from: () => query }) }))
vi.mock("@/lib/spotify/owner", () => ({ isPlaylistConfigured: () => true }))
vi.mock("@/lib/cooldown", () => ({ claimCooldown: async () => "claimed" }))
vi.mock("@/lib/playlist/assemble", () => ({ assemblePlaylist: async () => (order.push("assemble"), { ok: true }) }))
/** How long the faked top-up takes. */
const topUpMs = { value: 0 }
const finish = vi.fn(async () => { order.push("topup"); vi.setSystemTime(Date.now() + topUpMs.value); return { failed: false, fresh: false, cut: false } })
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
import { MAX_SEARCH_MS } from "@/lib/playlist/match"

const call = () => GET(new Request("https://flipside.test/api/cron/weekly-playlist", { headers: { authorization: "Bearer s3cret" } }))

beforeEach(() => {
  process.env.CRON_SECRET = "s3cret"
  vi.spyOn(console, "log").mockImplementation(() => {})
  finish.mockClear()
  stamps.length = 0
  order.length = 0
  topUpMs.value = 0
  vi.useFakeTimers({ toFake: ["Date"] })
})
afterEach(() => vi.useRealTimers())

describe("GET /api/cron/weekly-playlist", () => {
  it("stops the Feed top-up by a deadline inside maxDuration, not never", async () => {
    const t0 = Date.now()
    await call()
    expect(finish).toHaveBeenCalledTimes(1)
    const by = (finish.mock.calls[0] as unknown as [number])[0]
    // An absolute time: whatever the run spent before the top-up counts. The playlist's search (up to MAX_SEARCH_MS) and
    // the Spotify writes still fit in the rest of maxDuration (300 s), however late the user's turn began (#349).
    expect(by - t0).toBeLessThanOrEqual(300_000 - MAX_SEARCH_MS - 30_000 + 500)
    expect(by - t0).toBeGreaterThanOrEqual(150_000) // not less than the last start, or a late user would get no top-up at all
  })

  it("stamps the lock again right before the playlist step, so a long top-up never leaves it older than a run (#349)", async () => {
    topUpMs.value = 200_000 // the claim is now older than lib/playlist/lock RUN_MS (180 s)
    const t0 = Date.now()
    await call()
    const stamp = stamps.find((s) => s.order === "topup")
    expect(stamp, "a restamp between the top-up and assemble").toBeDefined()
    expect(Date.parse(stamp!.at!)).toBeGreaterThanOrEqual(t0 + 200_000)
  })
})
