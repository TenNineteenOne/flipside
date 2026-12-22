/** Feedback on the real RPCs (#175): a thumbs-up before this week's challenge row exists still credits the challenge. */
import { afterEach, expect, it } from "vitest"
import { admin, call, cleanup, newUser, seedRows } from "@/lib/feed-queue/check-kit"
import { POST } from "./route"

afterEach(cleanup)

const rows = async (table: string, userId: string) => (await admin.from(table).select("*").eq("user_id", userId)).data ?? []

it("thumbs-up creates the current-week row before the RPC, so progress counts", async () => {
  const u = await newUser()
  await seedRows(u, [{ key: "card" }])
  expect((await call(POST, "POST", "/api/feedback", { artistId: u.ids.card, signal: "thumbs_up" })).status).toBe(200)
  expect((await rows("user_challenges", u.id)).map((r) => r.progress)).toEqual([1])
  expect((await rows("feedback", u.id)).map((r) => r.signal)).toEqual(["thumbs_up"])
})

it("skip and thumbs-down don't assign a challenge", async () => {
  const u = await newUser()
  await seedRows(u, [{ key: "a" }, { key: "b" }])
  expect((await call(POST, "POST", "/api/feedback", { artistId: u.ids.a, signal: "skip" })).status).toBe(200)
  expect((await call(POST, "POST", "/api/feedback", { artistId: u.ids.b, signal: "thumbs_down" })).status).toBe(200)
  expect(await rows("user_challenges", u.id)).toEqual([])
  // skip writes no feedback row; both take the card off the Feed.
  expect((await rows("feedback", u.id)).map((r) => [r.artist_id, r.signal])).toEqual([[u.ids.b, "thumbs_down"]])
  expect((await rows("recommendation_cache", u.id)).every((r) => r.seen_at)).toBe(true)
})
