import { describe, expect, it, vi } from "vitest"
import { createRouteFakeDb, type Row } from "@/lib/api/__fixtures__/route-fake-db"
import { FeedQueue } from "@/lib/feed-queue"

const row = (n: number, over: Row = {}) => ({
  user_id: "u1", artist_id: `a${n}`, score: 100 - n, seen_at: null, skip_at: null, why: {}, expires_at: "2999-01-01T00:00:00.000Z",
  artist_data: { id: `a${n}`, name: `Artist ${n}`, popularity: n, topTracks: [{ id: `${n}`, name: "S", previewUrl: "https://p/x" }] }, ...over,
})
const make = (n: number, user: Row = {}) =>
  createRouteFakeDb({ users: [{ id: "u1", fame_level: 2, feed_artist_ids: null, ...user }], recommendation_cache: Array.from({ length: n }, (_, i) => row(i + 1)) })
const ids = (from: number, n: number) => Array.from({ length: n }, (_, i) => `a${from + i}`)

describe("FeedQueue.load", () => {
  it("saves the first 20 and returns the same list, in the same order, next time", async () => {
    const db = make(39)
    const first = await new FeedQueue(db.client, "u1").load()
    expect(first.ids).toEqual(ids(1, 20))
    expect(db.tables.users[0].feed_artist_ids).toEqual(first.ids)
    db.tables.recommendation_cache[30].score = 999 // a better artist lands in the reserve
    expect((await new FeedQueue(db.client, "u1").load()).ids).toEqual(first.ids)
  })

  it("rated, skipped and expired artists stay on the list; only unrated ones are shown", async () => {
    const db = make(20)
    await new FeedQueue(db.client, "u1").load()
    Object.assign(db.tables.recommendation_cache[0], { seen_at: "2026-01-01" })
    Object.assign(db.tables.recommendation_cache[1], { skip_at: "2026-01-01" })
    Object.assign(db.tables.recommendation_cache[2], { expires_at: "2020-01-01" })
    const feed = await new FeedQueue(db.client, "u1").load()
    expect(feed.cards.map((c) => c.id)).toEqual(ids(1, 20))
    expect(feed.unrated.map((c) => c.id)).toEqual(ids(3, 18))
  })

  it("an artist whose row was deleted frees its place, even when others come back", async () => {
    const db = make(39)
    await new FeedQueue(db.client, "u1").load()
    db.tables.recommendation_cache = db.tables.recommendation_cache.slice(9) // a1..a9 gone
    const feed = await new FeedQueue(db.client, "u1").load()
    expect(feed.ids).toEqual([...ids(10, 11), ...ids(21, 9)])
  })

  it("after a reset, starts a new list", async () => {
    const db = make(20)
    await new FeedQueue(db.client, "u1").load()
    await new FeedQueue(db.client, "u1").invalidate()
    db.tables.recommendation_cache = [row(50), row(51)]
    expect(await new FeedQueue(db.client, "u1").load()).toMatchObject({ ids: ["a50", "a51"], filling: true })
  })

  it("fame stop 0 hides unrated artists above the cap", async () => {
    const db = make(0, { fame_level: 0, feed_artist_ids: ["a60", "a1"] })
    db.tables.recommendation_cache = [row(60), row(1), row(70), row(2)]
    expect((await new FeedQueue(db.client, "u1").load()).ids).toEqual(["a1", "a2"])
  })

  it("never shows an artist without a preview", async () => {
    const db = make(2)
    db.tables.recommendation_cache[0].artist_data.topTracks = [{ id: "1", name: "S", previewUrl: null }]
    expect((await new FeedQueue(db.client, "u1").load()).ids).toEqual(["a2"])
  })

  it("when another request changed the list first, uses theirs", async () => {
    const db = make(39)
    const from = db.client.from
    let raced = false
    db.client.from = (t: string) => {
      const q = from(t)
      const update = q.update
      q.update = (p: Row) => {
        if (!raced) { raced = true; db.tables.users[0].feed_artist_ids = ids(5, 20) }
        return update(p)
      }
      return q
    }
    expect((await new FeedQueue(db.client, "u1").load()).ids).toEqual(ids(5, 20))
    expect(db.tables.users[0].feed_artist_ids).toEqual(ids(5, 20))
  })

  it("throws when the saved list can't be read, instead of making up another one", async () => {
    const db = createRouteFakeDb({ users: [], recommendation_cache: [row(1), row(2)] }, { users: "select" })
    await expect(new FeedQueue(db.client, "u1").load()).rejects.toThrow("feed list read failed")
  })

  describe("when the preview cache cannot be read (#284)", () => {
    const legacy = (n: number) => row(n, { artist_data: { id: `a${n}`, name: `Artist ${n}`, popularity: n, topTracks: [] } })

    it("shows the cards with baked previews and does not shorten the saved list", async () => {
      const db = createRouteFakeDb(
        { users: [{ id: "u1", fame_level: 2, feed_artist_ids: ["a1"] }], recommendation_cache: [row(1), legacy(2), row(3)], artist_tracks_cache: [] },
        { artist_tracks_cache: "select" },
      )
      const feed = await new FeedQueue(db.client, "u1").load()
      expect(feed.cards.map((c) => c.id)).toEqual(["a1", "a3"]) // the reserve still fills the shown list
      expect(db.tables.users[0].feed_artist_ids).toEqual(["a1"]) // but nothing is saved from a partial read
    })

    it("is an error only when nothing can be shown", async () => {
      const db = createRouteFakeDb(
        { users: [{ id: "u1", fame_level: 2, feed_artist_ids: ["a2"] }], recommendation_cache: [legacy(2)], artist_tracks_cache: [] },
        { artist_tracks_cache: "select" },
      )
      await expect(new FeedQueue(db.client, "u1").load()).rejects.toThrow("read failed")
    })
  })
})
