/** The weekly playlist job's time budget for the Feed top-up (#352). What it writes is in lib/feed-queue/feed-queue-edges.check.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const due = [{ id: "u1", fame_level: 2, flipside_playlist_id: "p1", playlist_artist_ids: [] }]
const query: Record<string, unknown> = {}
const stamps: { at: string | null; order: string }[] = []
const order: string[] = []
for (const m of ["select", "eq", "or", "order", "in"]) query[m] = () => query
const failRestamp = { on: false }
query.update = (patch: { playlist_requested_at?: string | null }) => {
  if (failRestamp.on && order.at(-1) === "topup" && (failRestamp.on = false, true)) return { eq: async () => ({ error: { message: "boom" } }) }
  if (patch.playlist_requested_at !== undefined) stamps.push({ at: patch.playlist_requested_at, order: order.join(",") })
  return query
}
/** Fake time the run has already spent when the queue read returns (users earlier in the run, or a slow read). */
const spent = { ms: 0 }
query.limit = async () => (vi.setSystemTime(Date.now() + spent.ms), { data: due, error: null })
vi.mock("@/lib/auth", () => ({ safeAuth: vi.fn() }))
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => ({ from: () => query }) }))
vi.mock("@/lib/spotify/owner", () => ({ isPlaylistConfigured: () => true }))
vi.mock("@/lib/cooldown", () => ({ claimCooldown: async () => "claimed" }))
/** The worst a playlist step takes: a token refresh, the search to its limit, the Spotify writes. */
const playlistMs = { value: 0, endedAt: 0 }
vi.mock("@/lib/playlist/assemble", () => ({ assemblePlaylist: async () => (order.push("assemble"), vi.setSystemTime(playlistMs.endedAt = Date.now() + playlistMs.value), { ok: true }) }))
/** How long the faked top-up takes. */
const topUpMs = { value: 0 }
/** The blocking part of the build, whether it ever ends, and a wait on the fake timers (so a cap can pass meanwhile). */
const blocking = { ms: 0, hangs: false, waitMs: 0 }
/** `until`: a background part that uses every ms it is given (the worst case), up to its deadline. */
/** A top-up that waits on the fake timers (so the lock's heartbeat can fire meanwhile). */
const topUpWait = { ms: 0 }
const finish = vi.fn(async (by?: number, _opts?: { colours?: boolean }) => {
  order.push("topup")
  if (topUpWait.ms) await new Promise((r) => setTimeout(r, topUpWait.ms))
  vi.setSystemTime(Math.max(Date.now() + topUpMs.value, topUpMs.value === 0 && by ? by : 0))
  return { failed: false, fresh: false, cut: false }
})
const stop = vi.fn(async () => void order.push("stop"))
/** Feed builds started. */
const builds = { n: 0 }
vi.mock("@/lib/recommendation/refresh-feed", () => ({
  buildFeed: async () => {
    builds.n++
    if (blocking.hangs) return new Promise(() => {})
    if (blocking.waitMs) await new Promise((r) => setTimeout(r, blocking.waitMs))
    vi.setSystemTime(Date.now() + blocking.ms)
    return { finish, stop }
  },
  stopWhenBack: (p: Promise<{ stop(): Promise<void> }>) => void p.then((late) => late.stop()), // the real one: refresh-feed.test.ts
}))
/** How long each Feed load takes (the top-up's own, then the playlist's). */
const loadMs = { value: 0 }
const feed = { filling: true, cards: Array.from({ length: 20 }), ids: [], unrated: [] }
const loads = { n: 0 }
/** Cards of each load in turn, when set (then the last repeats). */
const cardsPerLoad: number[] = []
/** The first this many loads left artists out (`Feed.partial`). */
const partialLoads = { n: 0 }
vi.mock("@/lib/feed-queue", () => ({
  MIN_FRESH_CARDS: 5,
  FeedQueue: class {
    static changedSince = async () => new Set(["u1"])
    load = async () => {
      loads.n++
      vi.setSystemTime(Date.now() + loadMs.value)
      const n = cardsPerLoad.length ? cardsPerLoad[Math.min(loads.n, cardsPerLoad.length) - 1] : undefined
      const read = n === undefined ? feed : { ...feed, cards: Array.from({ length: n }) }
      return loads.n <= partialLoads.n ? { ...read, partial: true } : read
    }
  },
}))

import { GET } from "./route"
import { MAX_SEARCH_MS } from "@/lib/playlist/match"

const call = () => GET(new Request("https://flipside.test/api/cron/weekly-playlist", { headers: { authorization: "Bearer s3cret" } }))

beforeEach(() => {
  process.env.CRON_SECRET = "s3cret"
  vi.spyOn(console, "log").mockImplementation(() => {})
  finish.mockClear()
  stop.mockClear()
  topUpWait.ms = 0
  blocking.waitMs = 0
  stamps.length = 0
  order.length = 0
  topUpMs.value = 0
  spent.ms = 0
  blocking.ms = 0
  blocking.hangs = false
  playlistMs.value = 0
  loadMs.value = 0
  builds.n = 0
  loads.n = 0
  cardsPerLoad.length = 0
  partialLoads.n = 0
  feed.filling = true
  failRestamp.on = false
  vi.useFakeTimers({ toFake: ["Date"] })
})
afterEach(() => vi.useRealTimers())

describe("GET /api/cron/weekly-playlist", () => {
  it("a Feed that is not short is read once: the top-up's read goes to the playlist, and no build starts", async () => {
    feed.filling = false
    await call()
    expect([loads.n, builds.n, order]).toEqual([1, 0, ["assemble"]])
  })

  it("a Feed read with too few cards (a preview cache read only in part) is read again before the playlist", async () => {
    feed.filling = false
    cardsPerLoad.push(2, 20)
    const res = await call()
    expect([loads.n, builds.n, order]).toEqual([2, 0, ["assemble"]])
    expect(await res.json()).toMatchObject({ updated: 1 })
  })

  it("a partial Feed is read again before the playlist, however many cards it has (#291)", async () => {
    feed.filling = false
    partialLoads.n = 1
    await call()
    expect([loads.n, builds.n, order]).toEqual([2, 0, ["assemble"]])
  })

  it("stops the Feed top-up by a deadline inside maxDuration, not never", async () => {
    const t0 = Date.now()
    await call()
    expect(finish).toHaveBeenCalledTimes(1)
    const by = (finish.mock.calls[0] as unknown as [number])[0]
    // An absolute time: whatever the run spent before the top-up counts. The playlist's search (up to MAX_SEARCH_MS) and
    // the Spotify writes still fit in the rest of maxDuration (300 s), however late the user's turn began (#349).
    expect(by - t0).toBeLessThanOrEqual(300_000 - 10_000 - MAX_SEARCH_MS - 30_000 - 5_000 + 500)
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

  it("keeps the lock alive during a long top-up, so it never ages past lib/playlist/lock RUN_MS (180 s) before the restamp (#349)", async () => {
    vi.useFakeTimers()
    topUpWait.ms = 200_000
    const t0 = Date.now()
    const done = call()
    await vi.advanceTimersByTimeAsync(200_000)
    await done
    const during = stamps.filter((s) => s.at && Date.parse(s.at) > t0 && Date.parse(s.at) < t0 + 180_000)
    expect(during.length).toBeGreaterThan(0)
  })

  /** The worst case of one user's path, on a faked clock: nothing but the clock is real. */
  describe("the whole per-user path fits in maxDuration (300 s)", () => {
    const WORST_PLAYLIST_MS = 10_000 + MAX_SEARCH_MS + 30_000 // token refresh, search to its limit (a retry never passes it), writes

    it("a user started at the last moment, with a build that blocks 90 s and a background part that uses every ms it is given", async () => {
      const t0 = Date.now()
      spent.ms = 119_000
      blocking.ms = 90_000
      playlistMs.value = WORST_PLAYLIST_MS
      await call()
      expect(order).toEqual(["topup", "assemble"])
      expect(Date.now() - t0).toBeLessThanOrEqual(300_000)
    })

    it("a user started at the last moment whose build blocks for ever, after slow Feed loads: the blocking cut comes by the top-up's deadline", async () => {
      vi.useFakeTimers()
      const t0 = Date.now()
      spent.ms = 119_000
      loadMs.value = 5_000 // the top-up's own load, then the playlist's
      blocking.hangs = true
      playlistMs.value = WORST_PLAYLIST_MS
      const done = call()
      await vi.advanceTimersByTimeAsync(100_000)
      await done
      expect(order).toEqual(["assemble"])
      expect(playlistMs.endedAt - t0).toBeLessThanOrEqual(300_000) // the clock runs on past it only for the fake timers' sake
    })

    it("a top-up load that eats the whole budget starts no build: the Feed as it stands goes to the playlist", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {})
      spent.ms = 119_000
      loadMs.value = 95_000 // the top-up's own load runs past the top-up's deadline (210 s)
      await call()
      expect(builds.n).toBe(0)
      expect(order).toEqual(["assemble"])
      expect(String(error.mock.calls.at(-1))).toContain("no time left")
    })

    it("a user whose turn would begin after that moment is not started", async () => {
      spent.ms = 121_000
      await call()
      expect(finish).not.toHaveBeenCalled()
      expect(order).toEqual([])
    })

    it("a failed restamp leaves the user for tomorrow: no playlist step, and the lock is freed (#349)", async () => {
      failRestamp.on = true
      await call()
      expect(order).toEqual(["topup"])
      expect(stamps.some((s) => s.at !== null && Date.parse(s.at) < Date.now() - 10 * 60_000)).toBe(true) // freedStamp
    })

    it("the top-up skips the colour pass (no time limit of its own; the nightly job paints)", async () => {
      await call()
      expect(finish.mock.calls[0][1]).toEqual({ colours: false })
    })

    it("a build that blocks for ever is given up on after 90 s: the Feed as it stands goes to the playlist", async () => {
      vi.useFakeTimers() // timers too
      blocking.hangs = true
      const done = call()
      await vi.advanceTimersByTimeAsync(90_000)
      await done
      expect(order).toEqual(["assemble"])
    })

    it("a build given up on is stopped when it returns (aborted, its confirms flushed), not left running unawaited", async () => {
      vi.useFakeTimers()
      blocking.waitMs = 120_000
      const done = call()
      await vi.advanceTimersByTimeAsync(90_000)
      await done
      expect(stop).not.toHaveBeenCalled() // it has not returned yet
      await vi.advanceTimersByTimeAsync(30_000)
      expect(order).toEqual(["assemble", "stop"])
      expect(finish).not.toHaveBeenCalled()
    })
  })
})
