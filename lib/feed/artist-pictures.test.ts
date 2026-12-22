import { describe, it, expect, vi } from "vitest"
import { createFakeSupabase } from "@/lib/recommendation/__fixtures__/fake-supabase"
import { NO_COLOUR } from "@/lib/color-utils"

const extract = vi.hoisted(() => vi.fn(async (url: string): Promise<string> => (url.includes("broken") ? "#8b5cf6" : "#abcdef")))
vi.mock("@/lib/colour-extraction", () => ({ extractArtistColor: extract }))

import { backfillArtistPictures, fillArtistColours, fillArtistPictures } from "./artist-pictures"

const track = (albumImageUrl: string) => ({ previewUrl: "https://a/x.m4a", albumImageUrl })

describe("fillArtistPictures (#167)", () => {
  it("stores the album cover for an artist without a picture and never replaces one", async () => {
    const fake = createFakeSupabase({
      artists: [
        { id: "new", name: "New", image_url: null },
        { id: "old", name: "Old", image_url: "https://i.scdn.co/real" },
        { id: "none", name: "None", image_url: null },
      ],
      artist_tracks_cache: [
        { artist_id: "new", tracks: [track("https://is1-ssl.mzstatic.com/a.jpg")] },
        { artist_id: "old", tracks: [track("https://is1-ssl.mzstatic.com/b.jpg")] },
      ],
    })
    const got = await fillArtistPictures(fake.client, ["new", "old", "none"])
    expect(fake.tables.artists.map((a) => a.image_url)).toEqual([
      "https://is1-ssl.mzstatic.com/a.jpg",
      "https://i.scdn.co/real",
      null,
    ])
    expect([...got.keys()].sort()).toEqual(["new", "old"])
  })
})

describe("cover colours (#349)", () => {
  const row = (id: string) => ({ artist_id: id, artist_data: { imageUrl: `https://i.scdn.co/${id}` } })

  it("a failed extraction is not stored, so a later pass or night retries it", async () => {
    const fake = createFakeSupabase({
      artists: [{ id: "ok", name: "Ok", image_url: null, artist_color: null }, { id: "broken", name: "Broken", image_url: null, artist_color: null }],
    })
    const got = await fillArtistColours(fake.client, [row("ok"), row("broken")], new Map())
    expect(fake.tables.artists.map((a) => a.artist_color)).toEqual(["#abcdef", null])
    expect(got.get("ok")).toBe("#abcdef")
    expect(got.get("broken") ?? null).toBeNull()
  })

  it("the nightly retries a fallback stored before this fix, and still stores no fallback", async () => {
    expect(NO_COLOUR).toBe("#8b5cf6")
    const fake = createFakeSupabase({
      artists: [
        { id: "old", name: "Old", image_url: "https://i.scdn.co/old", artist_color: NO_COLOUR },
        { id: "broken", name: "Broken", image_url: "https://i.scdn.co/broken", artist_color: null },
        { id: "done", name: "Done", image_url: "https://i.scdn.co/done", artist_color: "#123456" },
      ],
    })
    await backfillArtistPictures(fake.client, Date.now() + 10_000)
    expect(fake.tables.artists.map((a) => a.artist_color)).toEqual(["#abcdef", null, "#123456"])
  })

  it("colours that fail every night cannot keep a newer artist out of the nightly 300", async () => {
    const stuck = Array.from({ length: 300 }, (_, i) => ({ id: `a${String(i).padStart(3, "0")}`, name: `S${i}`, image_url: "https://i.scdn.co/broken", artist_color: null }))
    const fake = createFakeSupabase({ artists: [...stuck, { id: "f-new", name: "New", image_url: "https://i.scdn.co/new", artist_color: null }] })
    extract.mockClear()
    const pivot = vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue("e0000000-0000-4000-8000-000000000000")
    await backfillArtistPictures(fake.client, Date.now() + 10_000)
    pivot.mockRestore()
    expect(fake.tables.artists.find((a) => a.id === "f-new")?.artist_color).toBe("#abcdef")
    expect(extract).toHaveBeenCalledTimes(300) // the read wraps past the start: 1 new row, then 299 stuck ones
  })
})
