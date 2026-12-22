/**
 * Queue-full gate (#175 F6a/F35): counts only unexpired unseen rows, and runs
 * before the cooldown claim so a queue-full 429 doesn't burn the cooldown.
 */
import { describe, it, expect, vi, beforeEach } from "vitest"
import { FeedQueue } from "@/lib/feed-queue"
import { NextRequest } from "next/server"
import { createRouteFakeDb, type Row } from "@/lib/api/__fixtures__/route-fake-db"

let db: ReturnType<typeof createRouteFakeDb>
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => db.client }))
vi.mock("@/lib/auth", () => ({ safeAuth: vi.fn(async () => ({ user: { id: "u1" } })) }))
const buildRecommendations = vi.fn()
vi.mock("@/lib/recommendation/engine", () => ({ buildRecommendations: (...a: unknown[]) => buildRecommendations(...a) }))
const afterFns: Array<() => Promise<void>> = []
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: (fn: () => Promise<void>) => afterFns.push(fn) }))
const extractArtistColor = vi.fn<(url: string) => Promise<string>>(async () => "#abcdef")
vi.mock("@/lib/colour-extraction", () => ({ extractArtistColor: (url: string) => extractArtistColor(url) }))

import { POST } from "./route"

const HOUR = 3_600_000
const iso = (ms: number) => new Date(ms).toISOString()
const queue = (n: number, expiresAt: string): Row[] =>
  Array.from({ length: n }, (_, i) => ({ id: `r${i}`, user_id: "u1", artist_id: `a${i}`, seen_at: null, expires_at: expiresAt }))

const call = (query = "") =>
  POST(new NextRequest(`https://flipside.test/api/recommendations/generate${query}`, {
    method: "POST",
    headers: { origin: "https://flipside.test", host: "flipside.test" },
  }))

beforeEach(() => {
  buildRecommendations.mockReset()
  buildRecommendations.mockResolvedValue({
    count: 0, pending: false, finish: async () => {}, softenedFilters: [],
    metrics: { firstBatchMs: 0, primaryMs: 0, previewMs: 0, misses: 0, retries: 0, rateLimited: false },
  })
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
})

describe("POST /api/recommendations/generate queue-full gate", () => {
  it("60 expired unseen rows don't count as a full queue (returning user)", async () => {
    db = createRouteFakeDb({
      users: [{ id: "u1", last_generated_at: null }],
      recommendation_cache: queue(60, iso(Date.now() - HOUR)),
    })
    const res = await call()
    expect(res.status).toBe(200)
    expect(buildRecommendations).toHaveBeenCalledOnce()
  })

  it("60 unexpired unseen rows → queue-full 429 without consuming the cooldown", async () => {
    db = createRouteFakeDb({
      users: [{ id: "u1", last_generated_at: null }],
      recommendation_cache: queue(60, iso(Date.now() + HOUR)),
    })
    const res = await call()
    expect(res.status).toBe(429)
    expect(await res.json()).toEqual({
      error: "Your discovery queue is full. Please review some artists before generating more.",
    })
    expect(db.tables.users[0].last_generated_at).toBeNull()
    expect(buildRecommendations).not.toHaveBeenCalled()
  })

  it("a missing user row answers 401 first (deleted account, #222), though the queue count now runs alongside it", async () => {
    db = createRouteFakeDb({ users: [], recommendation_cache: queue(60, iso(Date.now() + HOUR)) })
    const res = await call()
    expect(res.status).toBe(401)
    expect(buildRecommendations).not.toHaveBeenCalled()
  })

  it("a failed user read is a server error (500), not \"User not found\" (#349)", async () => {
    db = createRouteFakeDb({ users: [{ id: "u1", last_generated_at: null }], recommendation_cache: [] }, { users: "select" })
    const res = await call()
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: "An unexpected error occurred" })
    expect(buildRecommendations).not.toHaveBeenCalled()
  })

  it("logs the stage clocks it is given, skipping absent ones", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    buildRecommendations.mockResolvedValue({
      count: 1, pending: false, finish: async () => {},
      metrics: { firstBatchMs: 1, primaryMs: 2, previewMs: 1, misses: 0, retries: 0, rateLimited: false, gatherMs: 3, similarMs: 4, exclusionsMs: 5 },
    })
    db = createRouteFakeDb({ users: [{ id: "u1", last_generated_at: null }], recommendation_cache: [] })
    expect((await call()).status).toBe(200)
    const line = log.mock.calls.map((c) => String(c[0])).findLast((l) => l.startsWith("[gen-timing] "))
    expect(line).toContain("firstBatch=1 primary=2 preview=1 gather=3 similar=4 exclusions=5 total=")
    expect(line).not.toContain("bleed=")
  })

  it("cooling → the cooldown 429 body is unchanged", async () => {
    db = createRouteFakeDb({ users: [{ id: "u1", last_generated_at: iso(Date.now() - 1000) }] })
    const res = await call()
    expect(res.status).toBe(429)
    expect(await res.json()).toEqual({ error: "Please wait before generating more recommendations" })
  })
})

describe("POST /api/recommendations/generate?replace=true", () => {
  const old = iso(Date.now() - HOUR)
  const row = (id: string, extra: Row = {}): Row =>
    ({ id, user_id: "u1", artist_id: id, seen_at: null, skip_at: null, created_at: old, expires_at: iso(Date.now() + HOUR), ...extra })
  const seedDb = () => {
    db = createRouteFakeDb({
      users: [{ id: "u1", last_generated_at: null }],
      recommendation_cache: [row("unseen"), row("seen", { seen_at: old }), row("dismissed", { skip_at: old })],
    })
  }
  /** Rows still live (the old queue is expired, not deleted). */
  const ids = () => db.tables.recommendation_cache.filter((r) => String(r.expires_at) > iso(Date.now())).map((r) => r.id).sort()

  it("drops only the old unseen rows: never a seen or dismissed row, nor one the build just wrote", async () => {
    seedDb()
    db.tables.users[0].feed_artist_ids = ["unseen"]
    buildRecommendations.mockImplementation(async () => {
      db.tables.recommendation_cache.push(row("fresh", { created_at: iso(Date.now()) }))
      return { count: 1, pending: false, finish: async () => {}, metrics: { firstBatchMs: 0, primaryMs: 0, previewMs: 0, misses: 0, retries: 0, rateLimited: false } }
    })
    expect((await call("?replace=true")).status).toBe(200)
    expect(ids()).toEqual(["dismissed", "fresh", "seen"])
    expect(db.tables.users[0].feed_artist_ids).toBeNull() // the next read starts a new list
    expect(db.tables.recommendation_cache).toHaveLength(4) // a card still open elsewhere can be rated
    await afterFns.at(-1)!() // the build ended with one card: an outage, so the old queue comes back
    expect(ids()).toEqual(["dismissed", "fresh", "seen", "unseen"])
  })

  it("a source outage answers 503 even while background work is pending", async () => {
    seedDb()
    buildRecommendations.mockResolvedValue({ count: 0, sourceDown: true, pending: true, finish: async () => {}, metrics: {} })
    expect((await call()).status).toBe(503)
  })

  it("keeps the old queue when the build throws or writes nothing", async () => {
    seedDb()
    expect((await call("?replace=true")).status).toBe(200) // default mock: count 0
    expect(ids()).toEqual(["dismissed", "seen", "unseen"])

    seedDb()
    buildRecommendations.mockRejectedValue(new Error("upstream down"))
    expect((await call("?replace=true")).status).toBe(500)
    expect(ids()).toEqual(["dismissed", "seen", "unseen"])
  })
})

describe("POST /api/recommendations/generate colour pass (#175 F-G)", () => {
  const withArt = (rows: Row[]): Row[] => rows.map((r) => ({ ...r, artist_data: { imageUrl: `https://i.scdn.co/${r.artist_id}` } }))

  beforeEach(() => {
    afterFns.length = 0
    extractArtistColor.mockClear()
  })

  it("decorates only unexpired unseen rows, skipping the expired backlog", async () => {
    const expired = withArt(queue(500, iso(Date.now() - HOUR)))
    const live = withArt(queue(3, iso(Date.now() + HOUR))).map((r): Row => ({ ...r, id: `l${r.id}`, artist_id: `live${r.artist_id}` }))
    db = createRouteFakeDb({ users: [{ id: "u1", last_generated_at: null }], recommendation_cache: [...expired, ...live], artists: [] })
    expect((await call()).status).toBe(200)
    for (const fn of afterFns) await fn()
    const urls = extractArtistColor.mock.calls.map((c) => c[0]).sort()
    expect(urls).toEqual(live.map((r) => r.artist_data.imageUrl).sort())
  })

  it("an unreadable colour map skips extraction instead of refetching every image", async () => {
    db = createRouteFakeDb(
      { users: [{ id: "u1", last_generated_at: null }], recommendation_cache: withArt(queue(3, iso(Date.now() + HOUR))) },
      { artists: "select" },
    )
    expect((await call()).status).toBe(200)
    for (const fn of afterFns) await fn()
    expect(extractArtistColor).not.toHaveBeenCalled()
  })

  it("stores the artist's colour of now on its rows, the default one too, and writes no row that has it", async () => {
    const row = (artist_id: string, artist_color: string | null): Row => ({
      id: artist_id, user_id: "u1", artist_id, seen_at: null, expires_at: iso(Date.now() + HOUR), artist_data: { name: artist_id, artist_color },
    })
    db = createRouteFakeDb({
      users: [{ id: "u1", last_generated_at: null }],
      recommendation_cache: [row("same", "#111111"), row("changed", "#111111"), row("none", null), row("default", null)],
      artists: [["same", "#111111"], ["changed", "#222222"], ["none", "#333333"], ["default", "#8b5cf6"]].map(([id, artist_color]) => ({ id, name: id, artist_color })),
    })
    await call()
    for (const fn of afterFns) await fn()
    expect(db.tables.recommendation_cache.map((r) => r.artist_data)).toEqual([
      { name: "same", artist_color: "#111111" }, { name: "changed", artist_color: "#222222" },
      { name: "none", artist_color: "#333333" }, { name: "default", artist_color: "#8b5cf6" },
    ])
    expect(db.log.filter((l) => l.table === "recommendation_cache" && l.op === "update")).toHaveLength(3)
  })

  it("a colour job that throws is logged, never thrown into the background work", async () => {
    db = createRouteFakeDb({ recommendation_cache: withArt(queue(3, iso(Date.now() + HOUR))) })
    const client = db.client as unknown as ConstructorParameters<typeof FeedQueue>[0]
    await expect(new FeedQueue(client, "u1").paint(() => Promise.reject(new Error("bad image")))).resolves.toBeNull()
    expect(console.error).toHaveBeenCalledWith("[generate] decoration-task failed", expect.any(Error))
  })

  it("an unreadable queue is logged, by the cap (which lets the build go on) and by the colour pass", async () => {
    db = createRouteFakeDb({ users: [{ id: "u1", last_generated_at: null }] }, { recommendation_cache: "select" })
    expect((await call()).status).toBe(200)
    expect(buildRecommendations).toHaveBeenCalledOnce()
    expect(console.error).toHaveBeenCalledWith("[generate] failed to check queue limit", expect.objectContaining({ message: expect.any(String) }))
    for (const fn of afterFns) await fn()
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/^\[generate\] colour pass read failed/))
  })
})
