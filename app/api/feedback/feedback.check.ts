/** Feedback on the real RPCs (#175): a thumbs-up before this week's challenge row exists still credits the challenge. */
import { afterEach, expect, it } from "vitest"
import { admin, call, cleanup, newUser, seedRows } from "@/lib/feed-queue/check-kit"
import { POST } from "./route"
import { DELETE } from "./[artistId]/route"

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

const live = async (userId: string) => (await rows("feedback", userId)).filter((r) => !r.deleted_at).map((r) => r.signal)

it("a DELETE that names the signal the device showed leaves a newer verdict from another device alone", async () => {
  const u = await newUser()
  await seedRows(u, [{ key: "a" }])
  const url = `/api/feedback/${u.ids.a}`
  await call(POST, "POST", "/api/feedback", { artistId: u.ids.a, signal: "thumbs_up" })
  await call(POST, "POST", "/api/feedback", { artistId: u.ids.a, signal: "thumbs_down" }) // the other device passed
  const refused = await call(DELETE, "DELETE", `${url}?signal=thumbs_up`, undefined, { artistId: u.ids.a })
  expect(refused.status).toBe(409)
  expect((refused.body as { signal: string }).signal).toBe("thumbs_down") // what the server holds, so the device can show it
  expect(await live(u.id)).toEqual(["thumbs_down"])
  // The same device un-likes what it really showed: the row goes.
  expect((await call(DELETE, "DELETE", `${url}?signal=thumbs_down`, undefined, { artistId: u.ids.a })).status).toBe(204)
  expect(await live(u.id)).toEqual([])
})

it("a DELETE with no signal still removes whatever verdict is there (History)", async () => {
  const u = await newUser()
  await seedRows(u, [{ key: "a" }])
  await call(POST, "POST", "/api/feedback", { artistId: u.ids.a, signal: "thumbs_down" })
  expect((await call(DELETE, "DELETE", `/api/feedback/${u.ids.a}`, undefined, { artistId: u.ids.a })).status).toBe(204)
  expect(await live(u.id)).toEqual([])
})

it("a DELETE with a signal that isn't one is refused", async () => {
  const u = await newUser()
  await seedRows(u, [{ key: "a" }])
  expect((await call(DELETE, "DELETE", `/api/feedback/${u.ids.a}?signal=nope`, undefined, { artistId: u.ids.a })).status).toBe(400)
})
