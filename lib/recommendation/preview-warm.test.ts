import { describe, it, expect, vi } from "vitest"
import { createFakeSupabase } from "./__fixtures__/fake-supabase"
import { warmPreviews } from "./preview-warm"
import type { Track } from "@/lib/music-provider/types"
import { UNSURE } from "./confirm-previews"
import { searchPreviews } from "@/lib/music-provider/previews"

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

// What it stores, and its error handling, run on the real tables: preview-warm.check.ts.
describe("warmPreviews", () => {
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

  it("goes past names Deezer gave no answer for, so a short blip or stuck names at the head do not end the night (#291)", async () => {
    const f = createFakeSupabase({
      artists: Array.from({ length: 12 }, (_, i) => ({ id: id(i + 1), name: `N${i}`, created_at: ago(1 + i / 100) })),
    })
    const r = await warmPreviews(f.client, {
      search: async (name) => (Number(name.slice(1)) < 8 ? UNSURE : [trk()]),
      deadline: Date.now() + 1e9,
      sleep: async () => {},
    })
    expect(r).toEqual({ checked: 12, positive: 4, negative: 0, failed: 8 })
  })

  it("sends a Deezer that is down only its breaker's calls: five, then one probe a minute", async () => {
    vi.useFakeTimers()
    let deezer = 0
    let itunes = 0
    vi.stubGlobal("fetch", async (url: string | URL) => {
      if (String(url).includes("deezer")) return (deezer++, new Response("", { status: 500 }))
      return (itunes++, Response.json({ results: [] }))
    })
    const f = createFakeSupabase({
      artists: Array.from({ length: 40 }, (_, i) => ({ id: id(i + 1), name: `Down ${i}`, created_at: ago(1 + i / 100) })),
    })
    const done = warmPreviews(f.client, { search: (name) => searchPreviews(name), deadline: Date.now() + 1e9 })
    await vi.advanceTimersByTimeAsync(400_000)
    const r = await done
    expect(r.checked).toBe(40)
    expect(itunes).toBeGreaterThanOrEqual(40)
    expect(deezer).toBeGreaterThanOrEqual(5)
    expect(deezer).toBeLessThanOrEqual(8) // 40 lookups 4 s apart are under 3 minutes
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
})
