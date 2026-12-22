/** Return to feed on the real RPC: the row outlives the nightly cron (fresh created_at and expires_at) and a failed stamp changes nothing. */
import { afterEach, expect, it } from "vitest"
import { admin, call, cleanup, kit, newUser, seedRows } from "@/lib/feed-queue/check-kit"
import { DELETE } from "./route"

afterEach(cleanup)

const DAY = 86_400_000
const row = async (id: string, artistId: string) =>
  (await admin.from("recommendation_cache").select("created_at, expires_at, seen_at, skip_at").eq("user_id", id).eq("artist_id", artistId).single()).data!
const dismiss = (artistId: string) => call(DELETE, "DELETE", `/api/dismiss/${artistId}`, undefined, { artistId })

it("a row created 10 days ago and dismissed 5 days ago survives the cron's expiry and the feed read", async () => {
  const u = await newUser()
  await seedRows(u, [{ key: "card", created: -10, seen: -5, skip: -5 }])
  expect((await dismiss(u.ids.card)).status).toBe(204)
  const r = await row(u.id, u.ids.card)
  expect([r.seen_at, r.skip_at]).toEqual([null, null])
  expect(Date.parse(r.created_at)).toBeGreaterThan(Date.now() - 3 * DAY) // the cron expires unseen rows created over 3 days ago
  expect(Date.parse(r.expires_at)).toBeGreaterThan(Date.now() + 29 * DAY) // the engine's 30-day lifetime
})

it("answers 500 and leaves the row dismissed when the stamp fails, so a retry is clean", async () => {
  const u = await newUser()
  await seedRows(u, [{ key: "card", created: -10, seen: -5, skip: -5 }])
  const before = await row(u.id, u.ids.card)
  kit.failing({ table: "recommendation_cache", method: "PATCH" })
  expect((await dismiss(u.ids.card)).status).toBe(500)
  expect(await row(u.id, u.ids.card)).toEqual(before)
})
