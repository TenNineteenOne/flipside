// What PreviewStore writes to the real artist_tracks_cache, and how a database error is answered.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { admin, cleanup, countingClient, kit, newUser, previewTrack } from "@/lib/feed-queue/check-kit"
import { PreviewStore } from "./preview-store"
import type { ConfirmOutcome } from "./confirm-previews"

afterEach(cleanup)
beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => {}))

const store = () => new PreviewStore(countingClient())
const positive = (artistId: string, name = "Artist"): ConfirmOutcome => ({ artistId, name, tracks: [previewTrack("t1")], definitiveEmpty: false, source: "itunes" })
const negative = (artistId: string, name = "Artist"): ConfirmOutcome => ({ artistId, name, tracks: [], definitiveEmpty: true, source: "itunes" })

/** Real artists (the table's foreign key needs them), named so cleanup removes them: key -> uuid. */
async function artists(...keys: string[]) {
  const u = await newUser()
  const { data, error } = await admin.from("artists").insert(keys.map((k) => ({ name: `${u.tag}-${k}`, name_lower: `${u.tag}-${k}` }))).select("id, name")
  if (error) throw new Error(error.message)
  const ids = Object.fromEntries(data.map((a) => [(a.name as string).slice(u.tag.length + 1), a.id as string]))
  return { u, ids, name: (k: string) => `${u.tag}-${k}` }
}
const stored = async (...ids: string[]) => (await admin.from("artist_tracks_cache").select("*").in("artist_id", ids)).data ?? []

describe("PreviewStore.collector", () => {
  it("persists a positive as source=itunes with its tracks and fetched_at, and never the guard's name", async () => {
    const { ids } = await artists("a")
    const c = store().collector()
    c.onConfirmOutcome(positive(ids.a))
    await c.flush()
    const [row] = await stored(ids.a)
    expect(row).toMatchObject({ artist_id: ids.a, source: "itunes" })
    expect(row.tracks).toHaveLength(1)
    expect(Date.now() - Date.parse(row.fetched_at)).toBeLessThan(60_000)
    expect(row.name).toBeUndefined()
  })

  it("persists a negative as source=none with empty tracks", async () => {
    const { ids } = await artists("a")
    const c = store().collector()
    c.onConfirmOutcome(negative(ids.a))
    await c.flush()
    expect(await stored(ids.a)).toEqual([expect.objectContaining({ artist_id: ids.a, source: "none", tracks: [] })])
  })

  it("skips non-uuid artistIds", async () => {
    const { ids } = await artists("a")
    const c = store().collector()
    c.onConfirmOutcome(positive("not-a-uuid"))
    c.onConfirmOutcome(positive(ids.a))
    await c.flush()
    expect((await stored(ids.a)).map((r) => r.artist_id)).toEqual([ids.a])
  })

  it("dedupes by artistId, last write wins", async () => {
    const { ids } = await artists("a", "b")
    const c = store().collector()
    c.onConfirmOutcome(positive(ids.a))
    c.onConfirmOutcome(negative(ids.a))
    c.onConfirmOutcome(positive(ids.b))
    await c.flush()
    const rows = await stored(ids.a, ids.b)
    expect(rows).toHaveLength(2)
    expect(rows.find((r) => r.artist_id === ids.a)?.source).toBe("none")
    expect(rows.find((r) => r.artist_id === ids.b)?.source).toBe("itunes")
  })

  it("a second flush for an artist replaces its row (one row per artist)", async () => {
    const { ids } = await artists("a")
    for (const o of [positive(ids.a), negative(ids.a)]) {
      const c = store().collector()
      c.onConfirmOutcome(o)
      await c.flush()
    }
    expect(await stored(ids.a)).toEqual([expect.objectContaining({ source: "none", tracks: [] })])
  })

  it("swallows an upsert error: flush resolves and nothing is stored", async () => {
    const { ids } = await artists("a")
    kit.failing({ table: "artist_tracks_cache", method: "POST" })
    const c = store().collector()
    c.onConfirmOutcome(positive(ids.a))
    await expect(c.flush()).resolves.toBeUndefined()
    expect(await stored(ids.a)).toEqual([])
  })

  it("flush is one upsert and no read of artists (the guard holds by construction, #175 E4a)", async () => {
    const { ids } = await artists("a", "b")
    const c = store().collector()
    c.onConfirmOutcome(positive(ids.a))
    c.onConfirmOutcome(negative(ids.b))
    kit.clearCounts()
    await c.flush()
    expect(kit.counts()).toEqual({ "artist_tracks_cache POST": 1 }) // the count is the promise
    expect(await stored(ids.a, ids.b)).toHaveLength(2)
  })

  it("poison guard (the warm-up's collector(true)): a name that disagrees with the artist's row is not written", async () => {
    const { ids, name } = await artists("real", "ok")
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const c = store().collector(true)
    c.onConfirmOutcome(positive(ids.real, "Imposter"))
    c.onConfirmOutcome(positive(ids.ok, name("ok")))
    await c.flush()
    expect((await stored(ids.real, ids.ok)).map((r) => r.artist_id)).toEqual([ids.ok])
  })

  it("an artist with no recorded outcome gets no row", async () => {
    const { ids } = await artists("a", "b")
    const c = store().collector()
    c.onConfirmOutcome(positive(ids.a))
    await c.flush()
    expect(await stored(ids.b)).toEqual([])
  })
})

describe("PreviewStore read errors", () => {
  it("rehydrate degrades to no rehydration and does not throw", async () => {
    const { ids } = await artists("a")
    await admin.from("artist_tracks_cache").insert({ artist_id: ids.a, tracks: [previewTrack("p")], source: "itunes" })
    kit.failing({ table: "artist_tracks_cache", method: "GET" })
    const cands = [{ artist: { id: ids.a, name: "A", genres: [], imageUrl: null, popularity: 0 } }]
    await expect(store().rehydrate(cands)).resolves.toBeUndefined()
    expect(cands[0].artist).not.toHaveProperty("topTracks")
  })

  it("readForDisplay throws, not an empty map that would drop every card (#284)", async () => {
    const { ids } = await artists("a")
    kit.failing({ table: "artist_tracks_cache", method: "GET" })
    await expect(store().readForDisplay([ids.a])).rejects.toThrow("read failed")
  })
})
