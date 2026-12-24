/** The one Feed rule that is about calls, not tables. Everything else about the Feed list is in the `*.check.ts` files. */
import { expect, it, vi } from "vitest"
import { assemblePlaylist } from "@/lib/playlist/assemble"
import { createFakeSupabase } from "@/lib/recommendation/__fixtures__/fake-supabase"
import { FeedQueue } from "."

it("FeedQueue.load reads the user and the queue side by side: both asked for before either answers", () => {
  const asked: string[] = []
  const never: unknown = new Proxy(() => {}, { get: (_t, p) => (p === "then" ? () => {} : never), apply: () => never })
  const client = { from: vi.fn((t: string) => (asked.push(t), never)) }
  void new FeedQueue(client as never, "u1").load()
  expect(asked).toEqual(["users", "recommendation_cache"])
})

const uuid = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`
const track = { id: "1", previewUrl: "https://p/1.m4a" }
/** A queue row; `legacy` has no baked previews, so its card needs the preview cache. */
const queued = (n: number, { legacy = false, seen = false } = {}) => ({
  user_id: "u1", artist_id: uuid(n), score: 1, why: {}, source: "s", skip_at: null,
  seen_at: seen ? new Date().toISOString() : null,
  created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 864e5).toISOString(),
  artist_data: { id: uuid(n), name: `A${n}`, spotifyId: "s", topTracks: legacy ? [] : [track] },
})
const cacheDown = (rows: ReturnType<typeof queued>[]) =>
  createFakeSupabase(
    {
      users: [{ id: "u1", fame_level: 2, feed_artist_ids: rows.map((r) => r.artist_id), last_generated_at: null }],
      recommendation_cache: rows,
    },
    { fail: { artist_tracks_cache: "error" } },
  ).client

it("a read that left artists out says so, and no playlist is made from it (#291)", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  const client = cacheDown([queued(1), queued(2, { legacy: true })])
  const queue = new FeedQueue(client, "u1")
  const feed = await queue.load()
  expect(feed).toMatchObject({ partial: true, unrated: [{ name: "A1" }] })
  await expect(queue.loadWhole()).rejects.toThrow("partial")
  expect(await assemblePlaylist(client, "u1", { ...feed, cards: [] })).toEqual({ ok: false, reason: "failed" })
})

it("a failed preview-cache read that leaves only rated cards is an error, not an empty Feed (#291)", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  await expect(new FeedQueue(cacheDown([queued(1, { seen: true }), queued(2, { legacy: true })]), "u1").load()).rejects.toThrow("preview cache")
  // Nothing unrated was left out: the person really has rated everything.
  const feed = await new FeedQueue(cacheDown([queued(1, { seen: true }), queued(2, { legacy: true, seen: true })]), "u1").load()
  expect(feed.unrated).toEqual([])
})
