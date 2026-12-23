import { describe, expect, it } from "vitest"
import { createFakeSupabase } from "@/lib/recommendation/__fixtures__/fake-supabase"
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
