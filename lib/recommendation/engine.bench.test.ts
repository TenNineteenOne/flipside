/**
 * Cost bench for buildRecommendations (opt-in: `BENCH=1 npx vitest run lib/recommendation/engine.bench`).
 * Real Last.fm adapter (cache layer + limiter) over a fake fetch (160 ms) and a fake
 * lastfm_cache store (30 ms); in-memory Supabase with 30 ms per query; iTunes 600 ms (both as measured 2026-12-18)
 * behind a 5-wide / 50 ms gate. Counts live calls + DB round trips to tier-1
 * return and after the background settles.
 *
 * The last test ("request guard", #328) always runs: the same cold build on a virtual clock, with ceilings on
 * request counts and on when each kind of request first starts, so a build that only gets slower fails too.
 */
import { describe, expect, it, vi } from "vitest"
import { createFakeSupabase, type Tables } from "./__fixtures__/fake-supabase"
import { LASTFM_GATE } from "@/lib/lastfm/live"
import { createOutbound } from "@/lib/outbound-call"
import type { Track } from "@/lib/music-provider/types"

const DB_MS = 30

const h = vi.hoisted(() => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fake: { client: null as any, tables: {} as Record<string, any[]>, queries: [] as unknown[] },
  lfm: {} as Record<string, number>,
  cacheReads: 0,
  log: [] as Array<[number, string]>,
  cacheWrites: 0,
  itunes: 0,
  /** Artists per far-pool tag list (default: as many as asked for). 11 leaves one usable name a tag, so the far pool can't fill its slots. */
  farListSize: undefined as number | undefined,
  store: new Map<string, { payload: unknown; fetched_at: string }>(),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  limiter: null as any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  itunesLimiter: null as any,
}))

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
function hash(s: string): number {
  let x = 2166136261
  for (let i = 0; i < s.length; i++) x = Math.imul(x ^ s.charCodeAt(i), 16777619)
  return x >>> 0
}

vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => h.fake.client, createClient: () => h.fake.client }))

vi.mock("@/lib/lastfm", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/lastfm")>()
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const hs = (s: string) => {
    let x = 2166136261
    for (let i = 0; i < s.length; i++) x = Math.imul(x ^ s.charCodeAt(i), 16777619)
    return x >>> 0
  }
  const GENRES = ["shoegaze", "dream pop", "post-punk", "trip-hop", "indie rock", "ambient", "noise pop", "slowcore"]
  const body = (u: URL): unknown => {
    const m = u.searchParams.get("method")
    if (m === "artist.getSimilar") {
      const a = u.searchParams.get("artist")!
      return { similarartists: { artist: Array.from({ length: 50 }, (_, i) => ({ name: `Artist ${hs(a + i) % 600}`, match: 1 - i / 50 })) } }
    }
    if (m === "tag.gettopartists") {
      const t = u.searchParams.get("tag")!
      const limit = Number(u.searchParams.get("limit") ?? 20)
      const n = limit === 20 ? limit : h.farListSize ?? limit // only the far pool asks for more than the default 20
      return { topartists: { artist: Array.from({ length: n }, (_, i) => ({ name: i % 2 ? `Artist ${hs(t + i) % 600}` : `Tagged ${t} ${i}` })) } }
    }
    if (m === "artist.getInfo") {
      const a = u.searchParams.get("artist")!
      const k = hs(a)
      return { artist: { stats: { listeners: String(10 ** (3 + (k % 4)) + (k % 997)) }, tags: { tag: [{ name: GENRES[k % 8] }, { name: GENRES[(k >> 3) % 8] }] } } }
    }
    return {}
  }
  const lastfm = mod.createLastfm({
    apiKey: () => "k",
    limiter: { run: (fn) => h.limiter.run(fn) },
    fetch: async (input) => {
      const u = new URL(String(input))
      const m = u.searchParams.get("method")!
      h.lfm[m] = (h.lfm[m] ?? 0) + 1
      h.log.push([Date.now(), `lfm:${m}`])
      await wait(160)
      return new Response(JSON.stringify(body(u)))
    },
    cache: {
      read: async (kind, key) => { h.cacheReads++; await wait(30); return h.store.get(`${kind}|${key}`) ?? null },
      readMany: async (kind, keys) => {
        h.cacheReads++
        await wait(30)
        const out = new Map<string, { payload: unknown; fetched_at: string }>()
        for (const k of keys) { const r = h.store.get(`${kind}|${k}`); if (r) out.set(k, r) }
        return out
      },
      write: async (kind, key, payload) => { h.cacheWrites++; await wait(30); h.store.set(`${kind}|${key}`, { payload, fetched_at: new Date().toISOString() }) },
    },
  })
  return { ...mod, lastfm }
})

vi.mock("@/lib/music-provider/itunes", () => ({
  searchTracksByArtist: (name: string): Promise<Track[] | null> =>
    h.itunesLimiter.run(async () => {
      h.itunes++
      h.log.push([Date.now(), "itunes"])
      await new Promise((r) => setTimeout(r, 600))
      let x = 2166136261
      for (let i = 0; i < name.length; i++) x = Math.imul(x ^ name.charCodeAt(i), 16777619)
      if ((x >>> 0) % 7 === 0) return []
      return [{ id: `it-${name}`, spotifyTrackId: null, name: `${name} song`, previewUrl: `https://a/${encodeURIComponent(name)}.m4a`, durationMs: 30000, albumName: "A", albumImageUrl: null, source: "itunes" }]
    }),
}))

// Deezer is the preview fallback (#280); keep it off the network and answering "failed".
vi.mock("@/lib/music-provider/deezer", () => ({ searchDeezerTracksByArtist: async () => null }))

import { buildRecommendations } from "./engine"

function seedDb(tables: Tables) {
  const f = createFakeSupabase({
    users: [{ id: "u1", selected_genres: ["shoegaze", "post-punk", "trip-hop"] }],
    seed_artists: ["Seed A", "Seed B", "Seed C", "Seed D", "Seed E"].map((name) => ({ user_id: "u1", name })),
    feedback: [], listened_artists: [], artists: [], recommendation_cache: [], artist_tracks_cache: [], saves: [],
    ...tables,
  })
  const from = f.client.from
  f.client.from = (t: string) => {
    const q = from(t)
    h.log.push([Date.now(), `db:${t}`])
    const then = q.then
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    q.then = (res: any, rej: any) => sleep(DB_MS).then(() => then.call(q, res, rej))
    return q
  }
  h.fake = f
}

function snap() {
  const lfmLive = Object.values(h.lfm).reduce((a, b) => a + b, 0)
  return { lfmLive, byMethod: { ...h.lfm }, lfmCacheReads: h.cacheReads, lfmCacheWrites: h.cacheWrites, dbQueries: h.fake.queries.length, itunes: h.itunes }
}

async function settle() {
  let last = ""
  for (let stable = 0; stable < 4; ) {
    await sleep(250)
    const s = JSON.stringify(snap())
    stable = s === last ? stable + 1 : 0
    last = s
  }
}

async function scenario(label: string, fresh: boolean, tables: Tables = {}) {
  if (fresh) { h.store.clear(); seedDb(tables) }
  h.fake.queries.length = 0
  h.lfm = {}; h.cacheReads = 0; h.cacheWrites = 0; h.itunes = 0
  h.limiter = createOutbound({ ...LASTFM_GATE, bucket: { ...LASTFM_GATE.bucket, capacity: Number(process.env.BENCH_CAP ?? LASTFM_GATE.bucket.capacity) } })
  h.itunesLimiter = createOutbound({ maxConcurrency: 5, minIntervalMs: 50, looseSpacing: !process.env.BENCH_STRICT }) // iTunes' gate (lib/music-provider/itunes.ts); BENCH_STRICT=1 measures true spacing
  let seed = 42
  vi.spyOn(Math, "random").mockImplementation(() => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31))
  const t0 = Date.now()
  const r = await buildRecommendations({ userId: "u1",  playThreshold: 5, popularityCurve: 0.95 })
  const tier1Ms = Date.now() - t0
  const atReturn = snap()
  await r.finish()
  const finishMs = Date.now() - t0
  await settle()
  const total = snap()
  const rows = h.fake.tables.recommendation_cache.length
  vi.restoreAllMocks()
  console.log(JSON.stringify({ label, metrics: r.metrics, count: r.count, tier1Ms, finishMs, atReturn, total, rows, adjacentFiller: h.fake.tables.recommendation_cache.filter((x) => x.source === "adjacent_bleed" || x.source === "far_pool").length }))
}

describe.skipIf(!process.env.BENCH)("engine cost bench", () => {
  it("measures", async () => {
    void hash
    await scenario("normal-cold", true)
    h.fake.tables.recommendation_cache.length = 0 // another user, same taste: shared caches warm
    await scenario("normal-warm", false)
    const listened = Array.from({ length: 600 }, (_, n) => ({ id: `l${String(n).padStart(4, "0")}`, user_id: "u1", artist_id: null, lastfm_artist_name: `Artist ${n}`, play_count: 8 }))
    await scenario("soften-cold", true, { listened_artists: listened })
    // Thin signal: 70% of the similar pool already heard, so the pick is short and backfills.
    await scenario("short-cold", true, { listened_artists: listened.filter((_, n) => n % 10 < 7) })
  }, 120_000)
})

/**
 * Request guard (#328): the same cold build on a virtual clock, so every timing is exact and nothing flakes.
 * It writes down when each outside request starts and pins what a slower or reordered build would change.
 */
async function virtualBuild(tables: Tables = {}) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
  try {
    h.store.clear(); seedDb(tables)
    h.fake.queries.length = 0
    h.lfm = {}; h.cacheReads = 0; h.cacheWrites = 0; h.itunes = 0; h.log.length = 0
    h.limiter = createOutbound(LASTFM_GATE)
    h.itunesLimiter = createOutbound({ maxConcurrency: 5, minIntervalMs: 50, looseSpacing: true })
    let seed = 42
    vi.spyOn(Math, "random").mockImplementation(() => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31))
    const t0 = Date.now()
    const drive = async <T,>(p: Promise<T>) => {
      let done = false
      void p.finally(() => { done = true })
      while (!done) await vi.advanceTimersByTimeAsync(5)
      return p
    }
    const r = await drive(buildRecommendations({ userId: "u1", playThreshold: 5, popularityCurve: 0.95 }))
    const tier1Ms = Date.now() - t0
    const atReturn = snap()
    const logAtReturn = h.log.length
    await drive(r.finish())
    await vi.advanceTimersByTimeAsync(5000)
    return { tier1Ms, bleedTimedOut: r.metrics.bleedTimedOut, atReturn, total: snap(), log: h.log.map(([t, e]) => [t - t0, e] as const), logAtReturn }
  } finally {
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
}

// Measured on main 019150c with the fakes above. Every number is a ceiling: a build that asks for more, or later, fails.
// When a change on purpose makes a build cheaper or faster, lower the ceiling; when it must cost more, raise it and say why in the commit.
const CEILING = {
  tier1Ms: 3250,
  // When each kind of request first starts (ms on the virtual clock).
  firstStartMs: { "db:feedback": 0, "db:saves": 0, "db:listened_artists": 0, "lfm:tag.gettopartists": 60, "lfm:artist.getSimilar": 250, "lfm:artist.getInfo": 980, itunes: 2540 },
  atReturn: { lfmLive: 185, lfmCacheReads: 9, lfmCacheWrites: 181, dbQueries: 251, itunes: 5, byMethod: { "tag.gettopartists": 21, "artist.getSimilar": 40, "artist.getInfo": 124 } },
  total: { lfmLive: 365, lfmCacheReads: 12, lfmCacheWrites: 365, dbQueries: 635, itunes: 44, byMethod: { "tag.gettopartists": 21, "artist.getSimilar": 40, "artist.getInfo": 304 } },
}

describe("engine request guard (#328)", () => {
  it("a cold build asks the outside services no more often, and no later, than recorded", async () => {
    const v = await virtualBuild()
    const first: Record<string, number> = {}
    for (const [t, e] of v.log) first[e] ??= t

    // Order rules. The hide-list reads (gate, "Less like this") start before any Last.fm call; the far pool (tag lists)
    // starts before the first run's similar lookups and is not waited for; the first iTunes call comes after the Last.fm ones.
    const firstLastfm = Math.min(first["lfm:tag.gettopartists"], first["lfm:artist.getSimilar"], first["lfm:artist.getInfo"])
    for (const t of ["db:feedback", "db:saves", "db:listened_artists", "db:recommendation_cache"]) expect(first[t], t).toBeLessThanOrEqual(firstLastfm)
    expect(first["lfm:tag.gettopartists"]).toBeLessThanOrEqual(first["lfm:artist.getSimilar"])
    expect(first.itunes).toBeGreaterThan(firstLastfm)

    // Speed: nothing starts later than it did. A new serial await shifts every later start and the tier-1 time.
    for (const [k, ms] of Object.entries(CEILING.firstStartMs)) expect(first[k], `first ${k}`).toBeLessThanOrEqual(ms)
    expect(v.tier1Ms).toBeLessThanOrEqual(CEILING.tier1Ms)

    // Count: every outside request by kind, at tier-1 return and after the background settles.
    for (const [when, got, max] of [["at return", v.atReturn, CEILING.atReturn], ["after settling", v.total, CEILING.total]] as const) {
      for (const k of ["lfmLive", "lfmCacheReads", "lfmCacheWrites", "dbQueries", "itunes"] as const) expect(got[k], `${k} ${when}`).toBeLessThanOrEqual(max[k])
      for (const [m, n] of Object.entries(max.byMethod)) expect(got.byMethod[m] ?? 0, `${m} ${when}`).toBeLessThanOrEqual(n)
    }
  }, 30_000)

  it("the first cards don't wait for the outside pools, and it costs no extra request (#163)", async () => {
    h.farListSize = 11 // a short far pool: the pick needs the adjacent pool, which misses its 1.5 s wait
    try {
      const v = await virtualBuild()
      expect(v.bleedTimedOut).toBeUndefined() // tier 1 returned while the pick still waited
      expect(v.tier1Ms).toBeLessThanOrEqual(CEILING.tier1Ms) // 4670 when it waited
      expect(v.total.itunes).toBeLessThanOrEqual(CEILING.total.itunes)
    } finally { h.farListSize = undefined }
  }, 30_000)
})
