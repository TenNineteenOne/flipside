/** What the nightly route calls, and with what. Its writes to the database are in the `*.check.ts` files. */
import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => ({ from: () => ({ delete: () => ({ lt: async () => ({ error: null }) }) }) }) }))
vi.mock("@/lib/auth", () => ({ safeAuth: vi.fn() }))
vi.mock("@/lib/feed-queue/nightly", () => ({ expireAndPrune: async () => ({ expired: 0, deleted: 0 }) }))
const pruneStaleCache = vi.fn(async (..._args: unknown[]) => {})
vi.mock("@/lib/lastfm/cache", () => ({ pruneStaleCache: (...args: unknown[]) => pruneStaleCache(...args) }))
const backfillArtistPictures = vi.fn(async (..._args: unknown[]) => {})
vi.mock("@/lib/feed/artist-pictures", () => ({ backfillArtistPictures: (...args: unknown[]) => backfillArtistPictures(...args) }))
const refreshStaleHistories = vi.fn(async (..._args: unknown[]) => 0)
vi.mock("@/lib/history/pull", () => ({ refreshStaleHistories: (...args: unknown[]) => refreshStaleHistories(...args) }))

import { GET } from "./route"

beforeEach(() => {
  process.env.CRON_SECRET = "s3cret"
  vi.spyOn(console, "log").mockImplementation(() => {})
})

describe("GET /api/cron/recommendations", () => {
  it("refreshes week-old listening histories, with a time limit (#242)", async () => {
    const start = Date.now()
    await GET(new Request("https://flipside.test/api/cron/recommendations", { headers: { authorization: "Bearer s3cret" } }))
    expect(refreshStaleHistories).toHaveBeenCalledOnce()
    expect(refreshStaleHistories.mock.calls[0][1]).toBeGreaterThan(start)
  })

  it("prunes the Last.fm cache only after the refresh and the pictures, so it can't use up their time (#360)", async () => {
    vi.clearAllMocks()
    await GET(new Request("https://flipside.test/api/cron/recommendations", { headers: { authorization: "Bearer s3cret" } }))
    const order = (f: { mock: { invocationCallOrder: number[] } }) => f.mock.invocationCallOrder[0]
    expect(order(pruneStaleCache)).toBeGreaterThan(order(refreshStaleHistories))
    expect(order(pruneStaleCache)).toBeGreaterThan(order(backfillArtistPictures))
  })
})
