import { describe, it, expect } from "vitest"
import { createFakeSupabase } from "./__fixtures__/fake-supabase"
import { warmPreviews } from "./preview-warm"
import type { Track } from "@/lib/music-provider/types"
import { UNSURE } from "./confirm-previews"

const id = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`
const trk = (): Track => ({ id: "1", spotifyTrackId: null, name: "n", previewUrl: "/api/preview/deezer/1", durationMs: 1, albumName: "", albumImageUrl: null, source: "deezer" })
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString()

function setup() {
  return createFakeSupabase({
    artists: [
      { id: id(1), name: "Has Row", created_at: ago(1) },
      { id: id(2), name: "Fresh Pos", created_at: ago(2) },
      { id: id(3), name: "Fresh Neg", created_at: ago(3) },
      { id: id(4), name: "Fresh Fail", created_at: ago(4) },
      { id: id(5), name: "Too Old", created_at: ago(30) },
    ],
    artist_tracks_cache: [{ artist_id: id(1), tracks: [trk()], source: "itunes", fetched_at: new Date().toISOString() }],
  })
}

describe("warmPreviews", () => {
  it("checks only recent artists without a cache row, writes outcomes, paces lookups", async () => {
    const f = setup()
    const asked: string[] = []
    const sleeps: number[] = []
    const r = await warmPreviews(f.client, {
      search: async (name) => (asked.push(name), name === "Fresh Pos" ? [trk()] : name === "Fresh Neg" ? [] : null),
      deadline: Date.now() + 1e9,
      sleep: async (ms) => void sleeps.push(ms),
    })
    expect(asked).toEqual(["Fresh Pos", "Fresh Neg", "Fresh Fail"]) // newest first, no Has Row / Too Old
    expect(r).toEqual({ checked: 3, positive: 1, negative: 1, failed: 1 })
    expect(sleeps).toEqual([4000, 4000])
    const rows = f.tables.artist_tracks_cache
    expect(rows.find((x) => x.artist_id === id(2))?.source).toBe("deezer")
    expect(rows.find((x) => x.artist_id === id(3))?.source).toBe("none")
    expect(rows.find((x) => x.artist_id === id(4))).toBeUndefined() // a failure is never cached
  })

  it("starts no lookup after the deadline", async () => {
    const f = setup()
    const t0 = Date.now()
    let clock = t0
    const asked: string[] = []
    const r = await warmPreviews(f.client, {
      search: async (name) => (asked.push(name), []),
      deadline: t0 + 10_000,
      now: () => clock,
      sleep: async (ms) => void (clock += ms),
    })
    // t=0 first lookup, +4000 second, +4000 third (t=8000), fourth would start at 12000 > deadline
    expect(asked.length).toBe(3)
    expect(r.checked).toBe(3)
    clock = t0 + 20_000
    const none = await warmPreviews(setup().client, { search: async () => [], deadline: t0 + 10_000, now: () => clock, sleep: async () => {} })
    expect(none.checked).toBe(0)
  })

  it("an error mid-page does not throw and the page's finished outcomes are still flushed", async () => {
    const f = setup()
    let n = 0
    const r = await warmPreviews(f.client, {
      search: async () => [trk()],
      deadline: Date.now() + 1e9,
      sleep: async () => {
        if (++n === 2) throw new Error("boom")
      },
    })
    expect(r.checked).toBe(2)
    expect(f.tables.artist_tracks_cache.map((x) => x.artist_id)).toContain(id(2))
  })

  it("stops after five answers in a row that Deezer did not give, so they cannot use up every night (#284)", async () => {
    const f = createFakeSupabase({
      artists: Array.from({ length: 12 }, (_, i) => ({ id: id(i + 1), name: `Stuck${i}`, created_at: ago(1 + i / 100) })),
    })
    const asked: string[] = []
    const r = await warmPreviews(f.client, {
      search: async (name) => (asked.push(name), UNSURE),
      deadline: Date.now() + 1e9,
      sleep: async () => {},
    })
    expect(asked).toHaveLength(5)
    expect(r.checked).toBe(5)
    expect(f.tables.artist_tracks_cache ?? []).toEqual([])
  })
})
