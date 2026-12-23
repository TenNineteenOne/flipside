/** GET /api/recommendations stamps its list (X-Feed-Built-At), so a Regenerate whose answer was lost can tell the new Feed from the old one. */
import { afterEach, expect, it } from "vitest"
import { NextRequest } from "next/server"
import { admin, cleanup, newUser, seedRows } from "@/lib/feed-queue/check-kit"
import { GET as readFeed } from "./route"

afterEach(cleanup)

/** check-kit's `call` keeps only status and body: the stamp is in the headers. */
async function read() {
  const res = await (readFeed as unknown as (req: NextRequest) => Promise<Response>)(new NextRequest("http://localhost:3000/api/recommendations"))
  const body = (await res.json()) as { recommendations: { id: string }[] }
  return { ids: body.recommendations.map((c) => c.id), builtAt: res.headers.get("X-Feed-Built-At"), now: res.headers.get("X-Server-Now") }
}

it("X-Feed-Built-At is when the oldest unrated card on the list was written; absent with none; X-Server-Now is the server's clock", async () => {
  const u = await newUser()
  await seedRows(u, [{ key: "old", created: -1 }, { key: "new", created: 0 }])
  const created = async (key: string) =>
    (await admin.from("recommendation_cache").select("created_at").eq("user_id", u.id).eq("artist_id", u.ids[key]).single()).data!.created_at as string
  const rate = (key: string) => admin.from("recommendation_cache").update({ seen_at: new Date().toISOString() }).eq("user_id", u.id).eq("artist_id", u.ids[key])
  const first = await read()
  expect(first.ids).toHaveLength(2)
  expect(Date.parse(first.builtAt!)).toBe(Date.parse(await created("old")))
  expect(Math.abs(Date.parse(first.now!) - Date.now())).toBeLessThan(60_000)
  // A rated card no longer counts: the list is as new as its unrated cards.
  await rate("old")
  expect(Date.parse((await read()).builtAt!)).toBe(Date.parse(await created("new")))
  await rate("new")
  const none = await read()
  expect(none.builtAt).toBeNull()
  expect(none.now).not.toBeNull()
})
