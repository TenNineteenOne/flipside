/** #175 F22: atomic per-source accumulate cooldown. */
import { describe, it, expect, vi, beforeEach } from "vitest"
import { createRouteFakeDb } from "@/lib/api/__fixtures__/route-fake-db"

let db: ReturnType<typeof createRouteFakeDb>
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => db.client }))
vi.mock("@/lib/auth", () => ({ safeAuth: vi.fn(async () => ({ user: { id: "u1" } })) }))
vi.mock("@/lib/crypto/username", () => ({ decryptUsername: (s: string) => s }))
vi.mock("next/server", async (orig) => ({ ...(await orig<object>()), after: (fn: () => unknown) => afters.push(fn) }))
const afters: Array<() => unknown> = []
const lastfmPlays = vi.fn()
vi.mock("@/lib/history/lastfm", () => ({ fetchLastfmPlays: (u: string) => lastfmPlays(u) }))
vi.mock("@/lib/lastfm", () => ({ lastfm: { artistInfo: async () => null } }))
const resolveListens = vi.fn(async () => {})
vi.mock("@/lib/history/ingest", () => ({ saveListens: async () => {}, resolveListens: () => resolveListens() }))

import { POST } from "./route"

const OLD = "2026-01-01T00:00:00.000Z"
const call = () =>
  POST(new Request("https://flipside.test/api/history/accumulate", {
    method: "POST",
    headers: { origin: "https://flipside.test", host: "flipside.test" },
    body: JSON.stringify({ source: "lastfm" }),
  }))

beforeEach(() => {
  db = createRouteFakeDb({
    users: [{ id: "u1", lastfm_username: "nick", statsfm_username: null, last_accumulated_lastfm_at: OLD, last_accumulated_statsfm_at: null }],
  })
  lastfmPlays.mockReset()
  resolveListens.mockClear()
  afters.length = 0
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
})

describe("POST /api/history/accumulate cooldown", () => {
  it("two concurrent requests run ONE sync; the other gets the 429", async () => {
    let release!: (v: unknown) => void
    lastfmPlays.mockReturnValue(new Promise((r) => { release = r }))
    const a = call()
    const b = call()
    const second = await b
    release([{ name: "Fav", plays: 400 }])
    const first = await a
    expect([first.status, second.status].sort()).toEqual([200, 429])
    expect(lastfmPlays).toHaveBeenCalledOnce()
  })

  it("a username changed mid-sync is not reported as a success", async () => {
    lastfmPlays.mockImplementation(async () => {
      db.tables.users[0].lastfm_username = "other"
      return [{ name: "Fav", plays: 400 }]
    })
    expect((await call()).status).toBe(409)
    expect(afters).toHaveLength(0)
  })

  it("a failed sync leaves a 1-minute wait, not a free retry", async () => {
    lastfmPlays.mockRejectedValue(new Error("boom"))
    const res = await call()
    expect(res.status).toBe(502)
    expect(await res.json()).toMatchObject({ error: "Last.fm isn't answering. Try again in a few minutes.", history: { error: "unavailable" } })
    const waitMs = Date.parse(db.tables.users[0].last_accumulated_lastfm_at) + 15 * 60_000 - Date.now()
    expect(waitMs).toBeGreaterThan(50_000)
    expect(waitMs).toBeLessThanOrEqual(60_000)
    expect((await call()).status).toBe(429)
    expect(lastfmPlays).toHaveBeenCalledOnce()
  })

  it("answers with the new status and leaves the slow half for after the response", async () => {
    lastfmPlays.mockResolvedValue([{ name: "Fav", plays: 400 }])
    const body = await (await call()).json()
    expect(body.history).toEqual({ at: expect.any(String), count: 1 })
    expect(resolveListens).not.toHaveBeenCalled()
    await afters[0]()
    expect(resolveListens).toHaveBeenCalledOnce()
  })
})
