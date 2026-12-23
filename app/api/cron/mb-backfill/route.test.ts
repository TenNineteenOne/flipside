/** Which artists the MusicBrainz backfill tries, and in what order. What it writes to artists is checked in mb-backfill.check.ts. */
import { describe, it, expect, vi, beforeEach } from "vitest"
import { createFakeSupabase } from "@/lib/recommendation/__fixtures__/fake-supabase"
import type { MbExternalIds } from "@/lib/artist-identity/musicbrainz"

let db: ReturnType<typeof createFakeSupabase>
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

describe("GET /api/cron/mb-backfill (#250)", () => {
  const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString()
  const later = () => new Date(Date.now() + DAY).toISOString()
  const cached = (id: string, extra: Record<string, unknown> = {}) => ({
    id: `c-${id}`, artist_id: id, seen_at: null, skip_at: null, expires_at: later(), ...extra,
  })

  it("tries Feed artists, then saved and liked, then never tried, then the oldest retries", async () => {
    db = createFakeSupabase({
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
    db = createFakeSupabase({ artists: [row("a", "never")] }, { fail: { [table]: () => true } })
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    expect((await call()).status).toBe(200)
    const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[mb-backfill]"))
    log.mockRestore()
    expect(lines).toEqual([`[mb-backfill] priority read failed: fake ${table} select failed`])
    expect(mb.searched).toEqual(["never"])
  })

  it("caps a run at 240, visible artists included", async () => {
    db = createFakeSupabase({
      artists: Array.from({ length: 250 }, (_, i) => row(`a${i}`, `a${i}`)),
      saves: [{ id: "s", artist_id: "a249" }],
    })

    expect((await (await call()).json()).scanned).toBe(240)
    expect(mb.searched[0]).toBe("a249")
    expect(new Set(mb.searched).size).toBe(240)
  })

  it("orders a tier across its URL-sized chunks", async () => {
    const artists = Array.from({ length: 450 }, (_, i) => row(`a${i}`, `a${i}`, { mbid_attempted_at: ago(i === 449 ? 90 : 20) }))
    db = createFakeSupabase({ artists, saves: artists.map((a) => ({ id: `s-${a.id}`, artist_id: a.id })) })

    await call()

    expect(mb.searched[0]).toBe("a449")
    expect(mb.searched).toHaveLength(240)
  })

  it("starts no artist once the time budget is spent", async () => {
    db = createFakeSupabase({ artists: [row("a", "a"), row("b", "b")] })
    const real = Date.now()
    const clock = vi.spyOn(Date, "now").mockImplementation(() => real + (mb.searched.length ? 241_000 : 0))

    const body = await (await call()).json()
    clock.mockRestore()

    expect(mb.searched).toEqual(["a"])
    expect(body.attempted).toBe(1)
    expect(byId("b").mbid_attempted_at).toBeNull()
  })
})
