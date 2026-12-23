/** The weekly Feed job's time budget (#352). What it does to the queue and the stamp is in lib/feed-queue/feed-queue-build.check.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const users = Array.from({ length: 4 }, (_, i) => ({ id: `u${i}`, fame_level: 2, onboarding_completed_at: "2026-01-01", lastfm_username: null }))
const query = { select: () => query, or: () => query, order: async () => ({ data: users, error: null }) }
vi.mock("@/lib/auth", () => ({ safeAuth: vi.fn() }))
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => ({ from: () => query }) }))
const released: Date[] = []
vi.mock("@/lib/feed-queue", () => ({ FeedQueue: class { claimBuild = async () => ({ release: async (to: Date) => void released.push(to) }) } }))
const regenerate = vi.fn()
vi.mock("@/lib/recommendation/refresh-feed", () => ({ regenerateFeed: (...a: unknown[]) => regenerate(...a) }))

import { GET } from "./route"

const call = () => GET(new Request("https://flipside.test/api/cron/weekly-feed", { headers: { authorization: "Bearer s3cret" } }))

beforeEach(() => {
  process.env.CRON_SECRET = "s3cret"
  // A Wednesday, 23:00 UTC: the last hourly run, so the whole queue is this run's share.
  vi.useFakeTimers({ now: Date.parse("2026-12-23T23:00:00Z") })
  regenerate.mockReset()
  released.length = 0
  vi.spyOn(console, "log").mockImplementation(() => {})
})
afterEach(() => vi.useRealTimers())

describe("GET /api/cron/weekly-feed", () => {
  it("gives every build the one deadline, 270 s from the run's start, whatever the earlier users took", async () => {
    const start = Date.now()
    regenerate.mockImplementation(async () => { vi.advanceTimersByTime(60_000); return "fresh" })
    await call()
    // The 4th would start at 180 s, past the 150 s start budget: never reached.
    expect(regenerate.mock.calls.map((c) => c[3])).toEqual([start + 270_000, start + 270_000, start + 270_000])
  })

  it("says how many it did not reach", async () => {
    regenerate.mockImplementation(async () => { vi.advanceTimersByTime(60_000); return "fresh" })
    const log = vi.mocked(console.log)
    await call()
    expect(log.mock.calls.map((c) => String(c[0])).find((l) => l.startsWith("[weekly-feed] due="))).toContain("deferred=1")
  })

  it("a build that throws releases its claim, so a later run that day tries again (#349)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    regenerate.mockRejectedValue(new Error("settle failed"))
    await call()
    expect(released).toHaveLength(4)
  })
})
