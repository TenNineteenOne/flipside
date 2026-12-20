import { describe, it, expect, vi } from "vitest"
import type { Artist, Track } from "@/lib/music-provider/types"

// iTunes answers 429 / breaker-open for every artist (null); Deezer has them all (#280).
vi.mock("@/lib/music-provider/itunes", () => ({ searchTracksByArtist: async () => null }))
vi.mock("@/lib/music-provider/deezer", () => ({
  searchDeezerTracksByArtist: async (name: string): Promise<Track[]> => [
    { id: name, spotifyTrackId: null, name, previewUrl: `/api/preview/deezer/${name}`, durationMs: 1, albumName: "", albumImageUrl: null, source: "deezer" },
  ],
}))
import { searchPreviews } from "@/lib/music-provider/previews"
import { confirmPlayableTracks, confirmToTarget, type ConfirmOutcome } from "./confirm-previews"

const artist = (n: number): Artist => ({ id: `id${n}`, name: `A${n}`, genres: [], imageUrl: null, popularity: 0 })

describe("confirm with iTunes down", () => {
  it("a Feed confirm still reaches target via Deezer and records source 'deezer'", async () => {
    const outcomes: ConfirmOutcome[] = []
    const items = Array.from({ length: 30 }, (_, i) => ({ artist: artist(i) }))
    const { kept } = await confirmToTarget(items, 20, (a) =>
      confirmPlayableTracks({ id: a.id, name: a.name }, { searchItunes: (n) => searchPreviews(n, 5), onConfirmOutcome: (o) => outcomes.push(o) }),
    )
    expect(kept).toHaveLength(20)
    expect(outcomes.length).toBeGreaterThanOrEqual(20)
    expect(outcomes.every((o) => o.source === "deezer" && !o.definitiveEmpty)).toBe(true)
    expect(kept[0].artist.topTracks?.[0].previewUrl).toBe("/api/preview/deezer/A0")
  })
})
