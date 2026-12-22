// The genre backfill's write phase on the real tables: a dry run writes nothing, and each user's own recommendation_cache blob is patched, never another's copied over it.
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { admin, cleanup, countingClient, newUser } from "@/lib/feed-queue/check-kit"

// Keep the check's checkpoint writes away from a real run's checkpoint file.
vi.hoisted(() => {
  process.env.BACKFILL_CHECKPOINT_PATH = `${process.env.TMPDIR ?? "/tmp"}/backfill-artist-genres.check.checkpoint.json`
})

import { phaseWrite, type Checkpoint } from "./backfill-artist-genres"

afterEach(cleanup)
beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => {}))

function checkpoint(id: string, name: string): Checkpoint {
  return {
    schema: 3,
    uniqueArtists: [{ id, name }],
    mbResults: { [id]: { mbid: "m", genres: ["shoegaze"], tags: [] } } as unknown as Checkpoint["mbResults"],
    lastfmResults: { [id]: { listeners: 100000, tags: [] } } as unknown as Checkpoint["lastfmResults"],
    writtenIds: [],
    stats: { artistsRows: 1, recommendationCacheRows: 2, uniqueIds: 1, mbMatched: 1, mbUnresolved: 0, lastfmMatched: 1, lastfmUnresolved: 0, artistsUpdated: 0, recCacheUpdated: 0 },
    startedAt: "",
    lastSavedAt: "",
  }
}

async function world() {
  const u = await newUser()
  const name = `${u.tag}-artist`
  const { data, error } = await admin.from("artists").insert({ name, name_lower: name, genres: [], popularity: null }).select("id").single()
  if (error) throw new Error(error.message)
  const id = data.id as string
  const artistData = (user: string) => ({ id, name, genres: [], popularity: 0, imageUrl: `img-${user}`, topTracks: [{ id: `t-${user}` }], artist_color: `color-${user}` })
  const rows = [u.id, u.by].map((user) => ({ user_id: user, artist_id: id, artist_data: artistData(user), score: 1, source: "check", why: { sourceArtists: [], genres: [] }, expires_at: new Date(Date.now() + 86_400_000).toISOString() }))
  const { data: made, error: rErr } = await admin.from("recommendation_cache").insert(rows).select("id, user_id, artist_id, artist_data")
  if (rErr) throw new Error(rErr.message)
  const artistsById = new Map([[id, { id, name, genres: [] as string[], popularity: null }]])
  const recRows = new Map([[id, made]]) as unknown as Parameters<typeof phaseWrite>[3]
  return { u, id, name, artistsById, recRows, artist: async () => (await admin.from("artists").select("genres, popularity").eq("id", id).single()).data! }
}

it("--dry-run writes nothing AND checkpoints nothing as written, so the real run still writes", async () => {
  const w = await world()
  const cp = checkpoint(w.id, w.name)
  await phaseWrite(cp, countingClient(), w.artistsById, new Map(), true)
  expect(cp.writtenIds).toEqual([])
  expect((await w.artist()).genres).toEqual([])

  await phaseWrite(cp, countingClient(), w.artistsById, new Map(), false)
  expect(cp.writtenIds).toEqual([w.id])
  expect((await w.artist()).genres).toEqual(["shoegaze"])
})

it("patches genres/popularity into each user's OWN artist_data (never copies one user's blob onto another's row)", async () => {
  const w = await world()
  await phaseWrite(checkpoint(w.id, w.name), countingClient(), w.artistsById, w.recRows, false)
  for (const user of [w.u.id, w.u.by]) {
    const { data } = await admin.from("recommendation_cache").select("artist_data").eq("user_id", user).eq("artist_id", w.id).single()
    const d = data!.artist_data
    expect(d.genres).toEqual(["shoegaze"])
    expect(d.popularity).toBeGreaterThan(0)
    expect(d.topTracks).toEqual([{ id: `t-${user}` }])
    expect(d.artist_color).toBe(`color-${user}`)
    expect(d.imageUrl).toBe(`img-${user}`)
  }
})
