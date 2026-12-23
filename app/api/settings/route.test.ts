/** #175 S8: non-string usernames get the route's 400, not a 500 from `.trim()`. What a patch saves is checked in settings.check.ts. */
import { describe, it, expect, vi } from "vitest"
import { createFakeSupabase } from "@/lib/recommendation/__fixtures__/fake-supabase"

const failing = vi.hoisted(() => ({ users: false }))
vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: () => createFakeSupabase({ users: [{ id: "u1" }] }, failing.users ? { fail: { users: "error" } } : {}).client,
}))
vi.mock("@/lib/auth", () => ({ safeAuth: vi.fn(async () => ({ user: { id: "u1" } })) }))
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }))
vi.mock("@/lib/history/pull", () => ({ pullHistory: vi.fn() }))

import { PATCH } from "./route"

const call = (body: unknown) =>
  PATCH(new Request("https://flipside.test/api/settings", {
    method: "PATCH",
    headers: { origin: "https://flipside.test", host: "flipside.test" },
    body: JSON.stringify(body),
  }))

describe("PATCH /api/settings type guards", () => {
  it.each([5, null, ["x"], { a: 1 }])("lastfmUsername %j → 400", async (v) => {
    const res = await call({ lastfmUsername: v })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "Invalid Last.fm username format" })
  })

  it.each([5, null, true])("statsfmUsername %j → 400", async (v) => {
    const res = await call({ statsfmUsername: v })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "Invalid stats.fm username format" })
  })

  // encodeURIComponent keeps dots, so "." / ".." would be read as path segments of /users/<name>/top/artists (#352).
  it.each([".", "..", "..."])("statsfmUsername %j → 400", async (v) => {
    expect((await call({ statsfmUsername: v })).status).toBe(400)
  })

  it("JSON null body → 400", async () => {
    expect((await call(null)).status).toBe(400)
  })
})

describe("PATCH /api/settings fame level (#205)", () => {
  it.each([-1, 5, 2.5, "2", null, true])("fameLevel %j → 400", async (v) => {
    const res = await call({ fameLevel: v })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "fameLevel must be an integer between 0 and 4" })
  })
})

describe("PATCH /api/settings when the saved username cannot be read (#352)", () => {
  it("answers a JSON 500, not Next's HTML error page", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    failing.users = true
    try {
      const res = await call({ lastfmUsername: "someone" })
      expect(res.status).toBe(500)
      expect(await res.json()).toEqual({ error: "An unexpected error occurred" })
    } finally {
      failing.users = false
    }
  })
})
