// The journeys' seed writes artist_data the way a Feed build does: the roster row as ArtistIdentity reads it, plus previews.
import { createRequire } from "node:module"
import { expect, it } from "vitest"
import { ArtistIdentity } from "@/lib/artist-identity"
import { createFakeSupabase } from "@/lib/recommendation/__fixtures__/fake-supabase"

const { artistData } = createRequire(import.meta.url)("./seed.cjs")

it("seed.cjs builds artist_data with the app's Artist fields and values", async () => {
  const row = { id: "a1", spotify_id: null, name: "Slowdive", name_lower: "slowdive", genres: ["shoegaze"], popularity: 64, image_url: "https://img.example.com/s.jpg" }
  const fromApp = (await new ArtistIdentity(createFakeSupabase({ artists: [row] }).client).batchRead(["Slowdive"])).get("slowdive")
  const tracks = [{ id: "t1" }]
  expect(artistData(row, tracks)).toEqual({ ...fromApp, topTracks: tracks })
})
