/** What generate answers from what a build reports (a source outage, its stage clocks). What it does to the queue is in the `*.check.ts` files. */
import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

const user = { data: { id: "u1", fame_level: 2 }, error: null }
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => user }) }) }) }) }))
vi.mock("@/lib/auth", () => ({ safeAuth: vi.fn(async () => ({ user: { id: "u1" } })) }))
vi.mock("@/lib/feed-queue", () => ({ FeedQueue: class { isFull = async () => ({ full: false, error: null }); claimBuild = async () => ({ release }) } }))
const release = vi.fn(async () => {})
const buildFeed = vi.fn()
vi.mock("@/lib/recommendation/refresh-feed", () => ({ buildFeed: (...a: unknown[]) => buildFeed(...a) }))
const background: (() => Promise<unknown>)[] = []
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: (fn: () => Promise<unknown>) => void background.push(fn) }))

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
  release.mockClear()
  background.length = 0
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
})

describe("POST /api/recommendations/generate", () => {
  it("a source outage answers 503 even while background work is pending", async () => {
    buildFeed.mockResolvedValue(built({ sourceDown: true, pending: true, metrics: {} }))
    expect((await call()).status).toBe(503)
  })

  it("gives the 30 s cooldown back after a failed build, and keeps it after a good one (#256)", async () => {
    // A 503's background part still runs: the cooldown comes back once it ends (it can throw), not with the answer.
    buildFeed.mockResolvedValue(built({ sourceDown: true, metrics: {}, finish: async () => { throw new Error("late") } }))
    expect((await call()).status).toBe(503)
    expect(release).not.toHaveBeenCalled()
    await expect(background.shift()!()).rejects.toThrow("late")
    expect(release).toHaveBeenCalledTimes(1)
    buildFeed.mockRejectedValue(new Error("boom"))
    expect((await call()).status).toBe(500)
    expect(release).toHaveBeenCalledTimes(2)
    release.mockClear()
    buildFeed.mockResolvedValue(built({ count: 5, replaced: true }))
    expect((await call()).status).toBe(200)
    expect(release).not.toHaveBeenCalled()
  })

  it("says when the build kept the queue over failed lookups (X-Feed-Kept), and only then", async () => {
    buildFeed.mockResolvedValue(built({ count: 0, replaced: false, kept: true, pending: false }))
    const t0 = Date.now()
    const kept = await call("?replace=true")
    // The set-aside deadline: 30 s before maxDuration, so a late Regenerate never strands the old queue.
    const settleBy = buildFeed.mock.calls[0][3] as number
    expect(settleBy).toBeGreaterThanOrEqual(t0 + 270_000)
    expect(settleBy).toBeLessThanOrEqual(Date.now() + 270_000)
    expect([kept.status, kept.headers.get("X-Feed-Kept")]).toEqual([200, "true"])
    // Not pending: the client shows "Your Feed is unchanged" at once instead of waiting for cards (and a playlist update).
    expect(await kept.json()).toMatchObject({ count: 0, pending: false })
    buildFeed.mockResolvedValue(built({ count: 0, replaced: false }))
    expect((await call("?replace=true")).headers.get("X-Feed-Kept")).toBeNull()
  })

  it("never answers 503 once the build wrote or re-queued cards (a Regenerate has set the old queue aside)", async () => {
    buildFeed.mockResolvedValue(built({ sourceDown: true, count: 3, replaced: true }))
    expect((await call("?replace=true")).status).toBe(200)
    buildFeed.mockResolvedValue(built({ sourceDown: true, count: 0, requeued: 2, replaced: true }))
    expect((await call("?replace=true")).status).toBe(200)
  })

  it("logs the stage clocks it is given, skipping absent ones", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    buildFeed.mockResolvedValue(built({ count: 1, metrics: { firstBatchMs: 1, primaryMs: 2, previewMs: 1, misses: 0, gatherMs: 3, similarMs: 4, exclusionsMs: 5 } }))
    expect((await call()).status).toBe(200)
    const line = log.mock.calls.map((c) => String(c[0])).findLast((l) => l.startsWith("[gen-timing] "))
    expect(line).toContain("firstBatch=1 primary=2 preview=1 gather=3 similar=4 exclusions=5 total=")
    expect(line).not.toContain("bleed=")
  })

  it("says whether the build set the old queue aside (X-Feed-Replaced), and asks for the mode the query names", async () => {
    const answer = async (replaced: boolean, query = "?replace=true") => {
      buildFeed.mockResolvedValue(built({ count: 0, replaced }))
      return (await call(query)).headers.get("X-Feed-Replaced")
    }
    expect(await answer(true)).toBe("true")
    expect(buildFeed).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), "replace now", expect.any(Number))
    expect(await answer(false)).toBe("false")
    expect(await answer(false, "")).toBe("false")
    expect(buildFeed).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), "append", expect.any(Number))
  })
})
