import { describe, it, expect } from "vitest"
import { createFakeSupabase } from "@/lib/recommendation/__fixtures__/fake-supabase"
import { fillArtistPictures } from "./artist-pictures"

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
