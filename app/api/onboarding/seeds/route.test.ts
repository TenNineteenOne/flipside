/** #175 S8: onboarding seeds 400 a `null` body. The 200 cap is the database's: lib/seed-picks/seed-picks.check.ts. */
import { describe, it, expect, vi, beforeEach } from "vitest"
import { randomUUID } from "node:crypto"
import { createRouteFakeDb } from "@/lib/api/__fixtures__/route-fake-db"

let db: ReturnType<typeof createRouteFakeDb>
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => db.client }))
vi.mock("@/lib/auth", () => ({ safeAuth: vi.fn(async () => ({ user: { id: "u1" } })) }))

import { POST } from "./route"

const artist = (id = randomUUID()) => ({ id, name: `A ${id.slice(0, 4)}`, imageUrl: null })
const call = (body: unknown) =>
  POST(new Request("https://flipside.test/api/onboarding/seeds", {
    method: "POST",
    headers: { origin: "https://flipside.test", host: "flipside.test" },
    body: JSON.stringify(body),
  }))
const seeds = (n: number, userId = "u1") =>
  Array.from({ length: n }, () => ({ user_id: userId, artist_id: randomUUID() }))

beforeEach(() => {
  db = createRouteFakeDb({ seed_artists: [] })
})

describe("POST /api/onboarding/seeds", () => {
  it("400s a JSON null body instead of throwing", async () => {
    const res = await call(null)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "artists must be an array of 3–200 entries" })
  })

  it("the same id twice is upserted once", async () => {
    const [a, b, c] = [artist(), artist(), artist()]
    db = createRouteFakeDb({ seed_artists: seeds(197), artists: [a, b, c].map(({ id, name }) => ({ id, name })) })
    const res = await call({ artists: [a, b, c, a] })
    expect(res.status).toBe(200)
    expect(db.log.find((l) => l.op === "upsert")?.payload).toHaveLength(3)
  })
})
