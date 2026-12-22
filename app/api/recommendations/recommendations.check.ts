/** GET /api/recommendations stamps its list (`builtAt`), so a Regenerate whose answer was lost can tell the new Feed from the old one. */
import { afterEach, expect, it } from "vitest"
import { admin, call, cleanup, newUser, seedRows } from "@/lib/feed-queue/check-kit"
import { GET as readFeed } from "./route"

afterEach(cleanup)

type Body = { recommendations: { id: string }[]; builtAt: string | null; now: string }
const read = async () => (await call(readFeed, "GET", "/api/recommendations")).body as Body

it("builtAt is when the oldest unrated card on the list was written; null with none; now is the server's clock", async () => {
  const u = await newUser()
  await seedRows(u, [{ key: "old", created: -1 }, { key: "new", created: 0 }])
  const created = async (key: string) =>
    (await admin.from("recommendation_cache").select("created_at").eq("user_id", u.id).eq("artist_id", u.ids[key]).single()).data!.created_at as string
  const first = await read()
  expect(first.recommendations).toHaveLength(2)
  expect(Date.parse(first.builtAt!)).toBe(Date.parse(await created("old")))
  expect(Math.abs(Date.parse(first.now) - Date.now())).toBeLessThan(60_000)
  // A rated card no longer counts: the list is as new as its unrated cards.
  await admin.from("recommendation_cache").update({ seen_at: new Date().toISOString() }).eq("user_id", u.id).eq("artist_id", u.ids.old)
  expect(Date.parse((await read()).builtAt!)).toBe(Date.parse(await created("new")))
  await admin.from("recommendation_cache").update({ seen_at: new Date().toISOString() }).eq("user_id", u.id).eq("artist_id", u.ids.new)
  expect((await read()).builtAt).toBeNull()
})
