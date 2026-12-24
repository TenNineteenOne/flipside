/** Feedback on the real RPCs (#175): a thumbs-up before this week's challenge row exists still credits the challenge. */
import { afterEach, expect, it, vi } from "vitest"
import { admin, call, cleanup, newUser, seedRows } from "@/lib/feed-queue/check-kit"
import { POST } from "./route"
import { DELETE } from "./[artistId]/route"

afterEach(async () => {
  vi.unstubAllGlobals()
  await cleanup()
})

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

it("a verdict another device sets just before the conditional DELETE writes is left alone (no check-then-act gap)", async () => {
  const u = await newUser()
  await seedRows(u, [{ key: "a" }])
  await call(POST, "POST", "/api/feedback", { artistId: u.ids.a, signal: "thumbs_up" })
  // The other device's Pass lands the moment this DELETE sends its write: after any read it made, before the write.
  const realFetch = globalThis.fetch
  let otherDevice: (() => Promise<unknown>) | null = () => call(POST, "POST", "/api/feedback", { artistId: u.ids.a, signal: "thumbs_down" })
  vi.stubGlobal("fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const write = (init.method === "PATCH" && new URL(href).pathname.endsWith("/feedback")) || href.includes("/rpc/rpc_delete_feedback_v2")
    if (write && otherDevice) {
      const run = otherDevice
      otherDevice = null
      await run()
    }
    return realFetch(input, init)
  })
  const refused = await call(DELETE, "DELETE", `/api/feedback/${u.ids.a}?signal=thumbs_up`, undefined, { artistId: u.ids.a })
  expect(otherDevice).toBeNull() // the other device did write in between
  expect(refused.status).toBe(409)
  expect((refused.body as { signal: string }).signal).toBe("thumbs_down")
  expect(await live(u.id)).toEqual(["thumbs_down"])
})

it("a DELETE leaves seen_at, skip_at and the challenge as they were (as rpc_delete_feedback_v2 did)", async () => {
  const u = await newUser()
  await seedRows(u, [{ key: "a" }])
  await call(POST, "POST", "/api/feedback", { artistId: u.ids.a, signal: "skip" })
  await call(POST, "POST", "/api/feedback", { artistId: u.ids.a, signal: "thumbs_up" })
  const before = { cache: await rows("recommendation_cache", u.id), challenges: await rows("user_challenges", u.id) }
  expect((await call(DELETE, "DELETE", `/api/feedback/${u.ids.a}?signal=thumbs_up`, undefined, { artistId: u.ids.a })).status).toBe(204)
  expect(await live(u.id)).toEqual([])
  expect({ cache: await rows("recommendation_cache", u.id), challenges: await rows("user_challenges", u.id) }).toEqual(before)
  // Already gone: a conditional DELETE is refused with what the server holds (none); a plain one is still a 204.
  const again = await call(DELETE, "DELETE", `/api/feedback/${u.ids.a}?signal=thumbs_up`, undefined, { artistId: u.ids.a })
  expect([again.status, (again.body as { signal: unknown }).signal]).toEqual([409, null])
  expect((await call(DELETE, "DELETE", `/api/feedback/${u.ids.a}`, undefined, { artistId: u.ids.a })).status).toBe(204)
})

it("clearDismiss on a thumbs POST clears skip_at and keeps seen_at; without it skip_at stays (a Like over a Dismiss)", async () => {
  const u = await newUser()
  await seedRows(u, [{ key: "a" }, { key: "b" }])
  for (const id of [u.ids.a, u.ids.b]) {
    await call(POST, "POST", "/api/feedback", { artistId: id, signal: "thumbs_up" })
    await call(POST, "POST", "/api/feedback", { artistId: id, signal: "skip" })
  }
  expect((await call(POST, "POST", "/api/feedback", { artistId: u.ids.a, signal: "thumbs_up", clearDismiss: true })).status).toBe(200)
  await call(POST, "POST", "/api/feedback", { artistId: u.ids.b, signal: "thumbs_up" })
  const marks = async (id: string) => {
    const r = (await rows("recommendation_cache", u.id)).find((x) => x.artist_id === id)!
    return [!!r.seen_at, !!r.skip_at]
  }
  expect(await marks(u.ids.a)).toEqual([true, false])
  expect(await marks(u.ids.b)).toEqual([true, true])
  // A Dismiss POST never clears the mark, flag or not.
  await call(POST, "POST", "/api/feedback", { artistId: u.ids.a, signal: "skip", clearDismiss: true })
  expect(await marks(u.ids.a)).toEqual([true, true])
})

it("clearDismiss leaves a skip_at newer than the request (a Dismiss from another device in between)", async () => {
  const u = await newUser()
  await seedRows(u, [{ key: "a" }])
  await call(POST, "POST", "/api/feedback", { artistId: u.ids.a, signal: "skip" })
  const later = new Date(Date.now() + 60_000).toISOString()
  await admin.from("recommendation_cache").update({ skip_at: later }).eq("user_id", u.id).eq("artist_id", u.ids.a)
  await call(POST, "POST", "/api/feedback", { artistId: u.ids.a, signal: "thumbs_up", clearDismiss: true })
  const r = (await rows("recommendation_cache", u.id))[0]
  expect(new Date(r.skip_at).toISOString()).toBe(later)
})
