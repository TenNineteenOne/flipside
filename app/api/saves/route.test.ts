/** A save stores the name on `artists`, for artists outside the Feed queue too (#175 F21, #288). */
import { describe, it, expect, vi, beforeEach } from "vitest"
import { createRouteFakeDb } from "@/lib/api/__fixtures__/route-fake-db"

let db: ReturnType<typeof createRouteFakeDb>
const rpc = vi.fn(async (_n: string, _a: Record<string, unknown>) => ({ error: null }))
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => ({ from: db.client.from, rpc }) }))
vi.mock("@/lib/auth", () => ({ safeAuth: vi.fn(async () => ({ user: { id: "u1" } })) }))

import { POST } from "./route"

const ID = "11111111-1111-4111-8111-111111111111"
const save = () =>
  POST(new Request("https://flipside.test/api/saves", {
    method: "POST",
    headers: { origin: "https://flipside.test", host: "flipside.test" },
    body: JSON.stringify({ artistId: ID }),
  }))

beforeEach(() => {
  rpc.mockClear()
  db = createRouteFakeDb({ artists: [{ id: ID, name: "Radiohead" }] })
})

describe("POST /api/saves artist_name", () => {
  it("is the name on `artists`, not the queue row's copy", async () => {
    db.tables.recommendation_cache = [{ user_id: "u1", artist_id: ID, artist_data: { name: "Feed Name" } }]
    expect((await save()).status).toBe(200)
    expect(db.tables.saves[0].artist_name).toBe("Radiohead")
    expect(db.tables.recommendation_cache[0].seen_at).toEqual(expect.any(String)) // off the Feed
  })

  it("an artist outside the queue has its name too", async () => {
    expect(await (await save()).json()).toEqual({ success: true, saved: true, playlistId: null })
    expect(db.tables.saves[0].artist_name).toBe("Radiohead")
  })

  it("a name that can't be read never fails the save", async () => {
    db = createRouteFakeDb({ artists: [{ id: ID, name: "Radiohead" }] }, { artists: "select" })
    expect((await save()).status).toBe(200)
    expect(db.tables.saves[0].artist_name).toBeNull()
  })
})

it("a card that cannot be marked met is logged, and the save still counts", async () => {
  db = createRouteFakeDb({ artists: [{ id: ID, name: "Radiohead" }] }, { recommendation_cache: "update" })
  const log = vi.spyOn(console, "error").mockImplementation(() => {})
  expect((await save()).status).toBe(200)
  expect(db.tables.saves).toHaveLength(1)
  expect(log).toHaveBeenCalledWith("[saves] seen_at err=fake recommendation_cache update failed")
  log.mockRestore()
})

describe("POST /api/saves weekly challenge", () => {
  it("credits a first save, not a repeat of an existing row", async () => {
    await save()
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc.mock.calls[0][1]).toMatchObject({ p_user_id: "u1", p_signal: "save", p_increment: 1 })
    expect(db.tables.user_challenges).toHaveLength(1)
    await save()
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it("still credits when the challenge row cannot be read (#249)", async () => {
    db = createRouteFakeDb({ artists: [{ id: ID, name: "Radiohead" }] }, { user_challenges: "select" })
    expect((await save()).status).toBe(200)
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it("a failed 'is it saved already?' read fails the save and credits nothing (T11, #313)", async () => {
    db = createRouteFakeDb({ users: [{ id: "u1" }], artists: [{ id: ID, name: "Radiohead" }], saves: [{ user_id: "u1", artist_id: ID }] }, { saves: "select" })
    vi.spyOn(console, "error").mockImplementation(() => {})
    const res = await save()
    expect(res.status).toBe(500)
    expect(rpc).not.toHaveBeenCalled()
    expect(db.tables.saves).toHaveLength(1)
  })

  it("an rpc failure never fails the save", async () => {
    rpc.mockResolvedValueOnce({ error: { message: "boom" } } as never)
    expect((await save()).status).toBe(200)
  })
})
