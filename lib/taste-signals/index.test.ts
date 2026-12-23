import { describe, expect, it, vi } from "vitest"
import { createFakeSupabase } from "@/lib/recommendation/__fixtures__/fake-supabase"
import type { FakeLastfm } from "@/lib/recommendation/__fixtures__/fake-lastfm"

vi.mock("@/lib/lastfm", async () => ({
  lastfm: (await import("@/lib/recommendation/__fixtures__/fake-lastfm")).createFakeLastfm(),
}))

import { lastfm } from "@/lib/lastfm"
import { readTasteSignals } from "."

describe("touchedGenres", () => {
  it("rejects on a failed read, so the far pool never calls played genres untouched (#349)", async () => {
    const { client } = createFakeSupabase({ listened_artists: [] }, { fail: { listened_artists: "error" } })
    await expect(readTasteSignals(client, "u1").touchedGenres()).rejects.toThrow(/listened genres read failed/)
  })
})

describe("gate", () => {
  it("hides another spelling of a favourite credit a passed artist leads, at exactly the play threshold (T18, #313)", async () => {
    const { client } = createFakeSupabase({
      artists: [{ id: "p", name: "Pa Ss" }, { id: "f", name: "Pa Ss, Guest" }],
      feedback: [{ id: "1", user_id: "u1", artist_id: "p", signal: "thumbs_down", deleted_at: null }],
      users: [{ id: "u1", selected_genres: [], lastfm_taste: { liked: [{ name: "Pa Ss, Guest", plays: 5, score: 5, genres: [] }] }, statsfm_taste: null }],
      listened_artists: [{ id: "l", user_id: "u1", artist_id: "f", lastfm_artist_name: "Pa Ss, Guest", play_count: 5 }],
      seed_artists: [], saves: [], recommendation_cache: [],
    })
    const taste = readTasteSignals(client, "u1")
    expect((await taste.start()).favourites).toEqual([]) // T4: a credit a passed artist leads steers nothing
    const gate = await taste.gate({ playThreshold: 5, starting: [] })
    expect(gate({ id: "f", name: "Pa Ss, Guest" }, "similar")).toBe("thumbs_down")
    expect(gate({ id: "x", name: "Pa Ss Guest" }, "similar")).toBe("thumbs_down")
    expect(gate({ id: "y", name: "Pa Ss Guests" }, "similar")).toBeNull()
  })
})

describe("passCut", () => {
  it("knows every passed artist from the start, also one too old to look up (T17, #313)", async () => {
    const lf = lastfm as FakeLastfm
    lf.reset()
    lf.similars.set("A", [{ name: "Near", match: 1 }])
    lf.similars.set("Pa Ss & Guest", [{ name: "Near", match: 1 }])
    const { client } = createFakeSupabase({
      artists: ["A", "Pa Ss", "Pa Ss & Guest"].map((name) => ({ id: name, name })),
      feedback: ["A", "Pa Ss"].map((name) => ({ id: name, user_id: "u1", artist_id: name, signal: "thumbs_down", deleted_at: null, created_at: new Date(Date.now() - 400 * 86_400_000).toISOString() })),
      saves: [{ id: "S", user_id: "u1", artist_id: "Pa Ss & Guest", created_at: new Date().toISOString() }],
      recommendation_cache: [{ id: "A", user_id: "u1", artist_id: "A", seen_at: new Date().toISOString() }],
      users: [{ id: "u1", selected_genres: [], lastfm_taste: null, statsfm_taste: null }],
      seed_artists: [], listened_artists: [],
    })
    expect((await readTasteSignals(client, "u1").passCut())("Near")).toBe(0.3)
  })
})
