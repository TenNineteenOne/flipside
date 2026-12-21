import { describe, it, expect, vi, beforeEach } from "vitest"
import { createRouteFakeDb } from "@/lib/api/__fixtures__/route-fake-db"
import type { MbExternalIds, MbResult } from "@/lib/artist-identity/musicbrainz"

let db: ReturnType<typeof createRouteFakeDb>
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => db.client }))
vi.mock("@/lib/auth", () => ({ safeAuth: vi.fn() }))

const mb = vi.hoisted(() => ({
  search: new Map<string, unknown>(),
  rels: new Map<string, unknown>(),
  searched: [] as string[],
}))
vi.mock("@/lib/artist-identity/musicbrainz", () => ({
  lookupArtistMbid: async (name: string) => {
    mb.searched.push(name)
    return mb.search.get(name) ?? { ok: true, value: null }
  },
  lookupArtistExternalIds: async (mbid: string) => mb.rels.get(mbid) ?? { ok: true, value: ids() },
}))

import { GET } from "./route"

const DAY = 86_400_000
const call = () =>
  GET(new Request("https://flipside.test/api/cron/mb-backfill", { headers: { authorization: "Bearer s3cret" } }))
const ids = (spotifyId: string | null = null): MbExternalIds => ({ spotifyId })
const ok = <T>(value: T): MbResult<T> => ({ ok: true, value })
const TRANSIENT = { ok: false, transient: true }
const row = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id, name, spotify_id: null, mbid: null, mbid_attempted_at: null, ...extra,
})
const byId = (id: string) => db.tables.artists.find((r) => r.id === id)!

beforeEach(() => {
  process.env.CRON_SECRET = "s3cret"
  vi.spyOn(console, "log").mockImplementation(() => {})
  mb.search.clear()
  mb.rels.clear()
  mb.searched = []
})

describe("GET /api/cron/mb-backfill (#175)", () => {
  it("a transient MB failure is retried after ~1 day, not 14; a genuine no-match waits the full interval", async () => {
    db = createRouteFakeDb({ artists: [row("a", "Down"), row("b", "Nobody"), row("c", "HalfDown")] })
    mb.search.set("Down", TRANSIENT)
    mb.search.set("Nobody", ok(null))
    mb.search.set("HalfDown", ok("mb-c"))
    mb.rels.set("mb-c", TRANSIENT)

    const res = await call()
    expect((await res.json()).transient).toBe(2)

    const age = (id: string) => (Date.now() - Date.parse(byId(id).mbid_attempted_at)) / DAY
    expect(age("a")).toBeGreaterThan(12.9) // re-queued once 14 days have "passed": tomorrow
    expect(age("b")).toBeLessThan(0.1) // definitive no-match: stamped now → 14 days
    expect(age("c")).toBeGreaterThan(12.9)
    expect(byId("c").mbid).toBe("mb-c") // kept; the retry reuses it
    expect(byId("c").spotify_id).toBeNull()
  })

  it("a row that already has an mbid reuses it for url-rels and never re-searches by name", async () => {
    db = createRouteFakeDb({ artists: [row("a", "Homonym", { mbid: "mb-real" })] })
    mb.search.set("Homonym", ok("mb-other"))
    mb.rels.set("mb-real", ok(ids("sp22charsAAAAAAAAAAAAAA")))

    await call()

    expect(mb.searched).toEqual([])
    expect(byId("a").mbid).toBe("mb-real")
    expect(byId("a").spotify_id).toBe("sp22charsAAAAAAAAAAAAAA")
  })
})

describe("GET /api/cron/mb-backfill (#250)", () => {
  const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString()
  const later = () => new Date(Date.now() + DAY).toISOString()
  const cached = (id: string, extra: Record<string, unknown> = {}) => ({
    id: `c-${id}`, artist_id: id, seen_at: null, skip_at: null, expires_at: later(), ...extra,
  })

  it("tries Feed artists, then saved and liked, then never tried, then the oldest retries", async () => {
    db = createRouteFakeDb({
      artists: [
        row("retry-new", "retry-new", { mbid_attempted_at: ago(20) }),
        row("retry-old", "retry-old", { mbid_attempted_at: ago(40) }),
        row("never", "never"),
        row("unliked", "unliked", { mbid_attempted_at: ago(15) }),
        row("liked", "liked", { mbid_attempted_at: ago(16) }),
        row("saved", "saved", { mbid_attempted_at: ago(17) }),
        row("unseen", "unseen", { mbid_attempted_at: ago(15) }),
        row("listed", "listed"),
        row("fresh", "fresh", { mbid_attempted_at: ago(1) }), // visible, but tried too recently
        row("done", "done", { spotify_id: "x" }),
      ],
      users: [{ id: "u", feed_artist_ids: ["listed", "done"] }, { id: "v", feed_artist_ids: null }],
      recommendation_cache: [cached("unseen"), cached("fresh"), cached("unliked", { seen_at: ago(1) })],
      saves: [{ id: "s", artist_id: "saved" }],
      feedback: [
        { id: "f1", artist_id: "liked", signal: "thumbs_up", deleted_at: null },
        { id: "f2", artist_id: "unliked", signal: "thumbs_up", deleted_at: ago(1) },
      ],
    })

    await call()

    expect(mb.searched).toEqual(["listed", "unseen", "saved", "liked", "never", "retry-old", "retry-new", "unliked"])
  })

  it.each(["users", "recommendation_cache", "saves", "feedback"])("a failed read of %s is logged, and the run goes on", async (table) => {
    db = createRouteFakeDb({ artists: [row("a", "never")] }, { [table]: "select" })
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    expect((await call()).status).toBe(200)
    const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[mb-backfill]"))
    log.mockRestore()
    expect(lines).toEqual([`[mb-backfill] priority read failed: fake ${table} select failed`])
    expect(mb.searched).toEqual(["never"])
  })

  it("caps a run at 240, visible artists included", async () => {
    db = createRouteFakeDb({
      artists: Array.from({ length: 250 }, (_, i) => row(`a${i}`, `a${i}`)),
      saves: [{ id: "s", artist_id: "a249" }],
    })

    expect((await (await call()).json()).scanned).toBe(240)
    expect(mb.searched[0]).toBe("a249")
    expect(new Set(mb.searched).size).toBe(240)
  })

  it("orders a tier across its URL-sized chunks", async () => {
    const artists = Array.from({ length: 450 }, (_, i) => row(`a${i}`, `a${i}`, { mbid_attempted_at: ago(i === 449 ? 90 : 20) }))
    db = createRouteFakeDb({ artists, saves: artists.map((a) => ({ id: `s-${a.id}`, artist_id: a.id })) })

    await call()

    expect(mb.searched[0]).toBe("a449")
    expect(mb.searched).toHaveLength(240)
  })

  it("starts no artist once the time budget is spent", async () => {
    db = createRouteFakeDb({ artists: [row("a", "a"), row("b", "b")] })
    const real = Date.now()
    const clock = vi.spyOn(Date, "now").mockImplementation(() => real + (mb.searched.length ? 241_000 : 0))

    const body = await (await call()).json()
    clock.mockRestore()

    expect(mb.searched).toEqual(["a"])
    expect(body.attempted).toBe(1)
    expect(byId("b").mbid_attempted_at).toBeNull()
  })
})
