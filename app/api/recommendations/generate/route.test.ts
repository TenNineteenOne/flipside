/** What generate answers from what a build reports (a source outage, its stage clocks). What it does to the queue is in the `*.check.ts` files. */
import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

const user = { data: { id: "u1", fame_level: 2 }, error: null }
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => user }) }) }) }) }))
vi.mock("@/lib/auth", () => ({ safeAuth: vi.fn(async () => ({ user: { id: "u1" } })) }))
vi.mock("@/lib/feed-queue", () => ({ FeedQueue: class { isFull = async () => ({ full: false, error: null }); claimBuild = async () => ({}) } }))
const buildFeed = vi.fn()
vi.mock("@/lib/recommendation/refresh-feed", () => ({ buildFeed: (...a: unknown[]) => buildFeed(...a) }))
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: () => {} }))

import { POST } from "./route"

const call = (query = "") =>
  POST(new NextRequest(`https://flipside.test/api/recommendations/generate${query}`, {
    method: "POST",
    headers: { origin: "https://flipside.test", host: "flipside.test" },
  }))
const built = (over: Record<string, unknown>) => ({
  count: 0, pending: false, finish: async () => {}, softenedFilters: [],
  metrics: { firstBatchMs: 0, primaryMs: 0, previewMs: 0, misses: 0 }, ...over,
})

beforeEach(() => {
  buildFeed.mockReset()
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
})

describe("POST /api/recommendations/generate", () => {
  it("a source outage answers 503 even while background work is pending", async () => {
    buildFeed.mockResolvedValue(built({ sourceDown: true, pending: true, metrics: {} }))
    expect((await call()).status).toBe(503)
  })

  it("logs the stage clocks it is given, skipping absent ones", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    buildFeed.mockResolvedValue(built({ count: 1, metrics: { firstBatchMs: 1, primaryMs: 2, previewMs: 1, misses: 0, gatherMs: 3, similarMs: 4, exclusionsMs: 5 } }))
    expect((await call()).status).toBe(200)
    const line = log.mock.calls.map((c) => String(c[0])).findLast((l) => l.startsWith("[gen-timing] "))
    expect(line).toContain("firstBatch=1 primary=2 preview=1 gather=3 similar=4 exclusions=5 total=")
    expect(line).not.toContain("bleed=")
  })

  it("says whether a Regenerate set the old queue aside: also for a build of only re-picked waiting rows (count 0)", async () => {
    const answer = async (over: Record<string, unknown>, query = "?replace=true") => {
      buildFeed.mockResolvedValue(built(over))
      return (await call(query)).json()
    }
    expect(await answer({ count: 0, requeued: 3, pending: true })).toMatchObject({ count: 0, pending: true, replaced: true })
    expect(await answer({ count: 0, requeued: 0, pending: true })).toMatchObject({ count: 0, pending: true, replaced: false })
    expect(await answer({ count: 5 })).toMatchObject({ replaced: true })
    expect(await answer({ count: 5 }, "")).toMatchObject({ replaced: false }) // append: nothing is set aside
  })
})
