/** /stats reads on the real PostgREST: artists in URL-safe chunks, and a failed read throws instead of undercounting. */
import { randomUUID } from "node:crypto"
import { afterEach, expect, it } from "vitest"
import { admin, cleanup, countingClient, kit, newUser, seedRows } from "@/lib/feed-queue/check-kit"
import { loadStats } from "./stats-data"

afterEach(cleanup)

it("chunks the artists read at <=200 ids (lib/supabase/list-read.ts)", async () => {
  const u = await newUser()
  const n = 1200
  const artists = Array.from({ length: n }, (_, i) => ({ id: randomUUID(), name: `${u.tag}-n${i}`, name_lower: `${u.tag}-n${i}`, genres: ["g"], popularity: 50 }))
  for (let i = 0; i < n; i += 200) {
    const { error } = await admin.from("artists").insert(artists.slice(i, i + 200))
    if (error) throw new Error(error.message)
    const { error: fErr } = await admin.from("feedback").insert(artists.slice(i, i + 200).map((a) => ({ user_id: u.id, artist_id: a.id, signal: "thumbs_up" })))
    if (fErr) throw new Error(fErr.message)
  }
  const s = await loadStats(countingClient(), u.id)
  expect(s.likedArtists).toHaveLength(n)
  expect(s.topGenres).toEqual([{ genre: "g", count: n }])
  // The count is the promise: one request per 200 ids keeps the URL under the host's limit.
  expect(kit.requests.filter((r) => r.table === "artists")).toHaveLength(6)
})

it.each(["feedback", "saves", "artists", "recommendation_cache"])("throws when the %s read fails instead of undercounting", async (table) => {
  const u = await newUser()
  await seedRows(u, [{ key: "a" }])
  await admin.from("feedback").insert({ user_id: u.id, artist_id: u.ids.a, signal: "thumbs_up" })
  await admin.from("saves").insert({ user_id: u.id, artist_id: u.ids.a })
  kit.failing({ table, method: "GET" })
  await expect(loadStats(countingClient(), u.id)).rejects.toThrow(/read failed/)
})
