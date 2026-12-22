/** Adding or removing a starting artist changes the next batch only: the Feed on screen stays. */
import { expect, it, vi } from "vitest"
import { createRouteFakeDb } from "@/lib/api/__fixtures__/route-fake-db"

let db: ReturnType<typeof createRouteFakeDb>
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => db.client }))
vi.mock("@/lib/auth", () => ({ safeAuth: vi.fn(async () => ({ user: { id: "u1" } })) }))

import { DELETE, POST } from "./route"

const ID = "11111111-1111-4111-8111-111111111111"
const request = (method: string, body?: object) =>
  new Request(`https://flipside.test/api/settings/seed-artists?id=${ID}`, {
    method,
    headers: { origin: "https://flipside.test", host: "flipside.test" },
    body: body && JSON.stringify(body),
  })

it("a seed change leaves the Feed queue and the list alone", async () => {
  db = createRouteFakeDb({
    users: [{ id: "u1", feed_artist_ids: ["waiting"] }],
    artists: [{ id: ID, name: "Radiohead" }],
    recommendation_cache: [{ user_id: "u1", artist_id: "waiting", seen_at: null }],
  })
  const seeds = () => db.tables.seed_artists.map((s) => s.artist_id)
  expect((await POST(request("POST", { artists: [{ id: ID, name: "Radiohead", imageUrl: null }] }))).status).toBe(200)
  expect(seeds()).toEqual([ID])
  expect((await DELETE(request("DELETE"))).status).toBe(200)
  expect(seeds()).toEqual([])
  expect([db.tables.users[0].feed_artist_ids, db.tables.recommendation_cache.length]).toEqual([["waiting"], 1])
})
