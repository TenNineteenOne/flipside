/** Settings on the real schema: what a patch saves, what it must leave alone, and the pull a new name starts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { admin, call, cleanup, listOf, newUser, rowsOf, seedRows, type U } from "@/lib/feed-queue/check-kit"
import { decryptUsername, encryptUsername } from "@/lib/crypto/username"
import { PATCH } from "./route"

// The pull itself is checked in lib/history/pull.check.ts; here only what the route hands it.
const pullHistory = vi.hoisted(() => vi.fn())
vi.mock("@/lib/history/pull", () => ({ pullHistory: (...a: unknown[]) => pullHistory(...a) }))

afterEach(cleanup)
beforeEach(() => pullHistory.mockReset())

const patch = (body: unknown) => call(PATCH, "PATCH", "/api/settings", body)
const user = async (u: U) => (await admin.from("users").select("*").eq("id", u.id).single()).data!

describe("fame level (#205)", () => {
  it.each([0, 4])("fameLevel %i is saved as fame_level", async (v) => {
    const u = await newUser()
    expect((await patch({ fameLevel: v })).status).toBe(200)
    expect((await user(u)).fame_level).toBe(v)
  })

  it.each(["playThreshold", "popularityCurve", "undergroundMode", "deepDiscovery", "adventurous"])(
    "retired key %s rejects the whole patch and saves nothing",
    async (key) => {
      const u = await newUser()
      const before = (await user(u)).fame_level
      const res = await patch({ fameLevel: 1, [key]: true })
      expect(res).toEqual({ status: 400, body: { error: `${key} is no longer a setting` } })
      expect((await user(u)).fame_level).toBe(before)
    },
  )
})

describe("deleted account", () => {
  it("401s instead of reporting success when the users row is gone", async () => {
    const u = await newUser()
    await admin.from("users").delete().eq("id", u.id)
    expect((await patch({ fameLevel: 1 })).status).toBe(401)
  })
})

describe("selectedGenres", () => {
  it("drops empty strings and duplicates, keeping order", async () => {
    const u = await newUser()
    expect((await patch({ selectedGenres: ["rock", "", "jazz", "rock"] })).status).toBe(200)
    expect((await user(u)).selected_genres).toEqual(["rock", "jazz"])
  })

  it("a NUL character is a 400 and saves nothing, not a database 500", async () => {
    const u = await newUser({ selected_genres: ["rock"] })
    expect((await patch({ selectedGenres: ["ro\u0000ck"] })).status).toBe(400)
    expect((await user(u)).selected_genres).toEqual(["rock"])
  })
})

describe("leaves the Feed alone (#294)", () => {
  it.each([
    ["changing genres", { selectedGenres: ["jazz"] }],
    ["clearing genres", { selectedGenres: [] }],
    ["how famous? (#205)", { fameLevel: 0, preferredMusicPlatform: "spotify" }],
  ])("%s", async (_name, body) => {
    const u = await newUser({ selected_genres: ["rock"] })
    await seedRows(u, [{ key: "waiting" }, { key: "met", seen: -1 }])
    await admin.from("users").update({ feed_artist_ids: [u.ids.waiting] }).eq("id", u.id)
    const rows = await rowsOf(u)
    expect((await patch(body)).status).toBe(200)
    expect(await rowsOf(u)).toEqual(rows)
    expect(await listOf(u)).toEqual(["waiting"])
  })
})

describe("connecting a source (#242)", () => {
  const seeded = (extra: Record<string, unknown> = {}) =>
    newUser({ statsfm_username: encryptUsername("old"), statsfm_taste: { liked: [1] }, lastfm_taste: { liked: [2] }, ...extra })

  it("saves the name, drops only that source's old favourites, and reports the pull", async () => {
    const u = await seeded()
    pullHistory.mockResolvedValue({ at: "now", count: 3 })
    const res = await patch({ statsfmUsername: " new " })
    expect(res.body).toEqual({ success: true, history: { statsfm: { at: "now", count: 3 } } })
    const row = await user(u)
    expect(decryptUsername(row.statsfm_username)).toBe("new")
    expect(row).toMatchObject({ statsfm_taste: null, lastfm_taste: { liked: [2] } })
    const [, userId, source, stored, trigger] = pullHistory.mock.calls[0]
    expect([userId, source, stored, trigger]).toEqual([u.id, "statsfm", row.statsfm_username, "connect"])
  })

  it.each(["pending", "cooling"])("a pull that is %s is left out of the answer", async (outcome) => {
    await seeded()
    pullHistory.mockResolvedValue(outcome)
    expect((await patch({ statsfmUsername: "new" })).body).toEqual({ success: true, history: {} })
  })

  it("re-sending the saved name keeps its favourites and pulls nothing", async () => {
    const u = await seeded()
    expect((await patch({ statsfmUsername: "old" })).status).toBe(200)
    expect((await user(u)).statsfm_taste).toEqual({ liked: [1] })
    expect(pullHistory).not.toHaveBeenCalled()
  })

  it("a name whose key is lost can be entered again", async () => {
    await seeded({ statsfm_username: "enc:v1:x" }) // too short to decrypt
    pullHistory.mockResolvedValue({ at: "now", count: 3 })
    expect((await patch({ statsfmUsername: "old" })).status).toBe(200)
    expect(pullHistory).toHaveBeenCalledOnce()
  })

  it("disconnecting clears the favourites and pulls nothing", async () => {
    const u = await seeded()
    expect((await patch({ statsfmUsername: "" })).status).toBe(200)
    expect(await user(u)).toMatchObject({ statsfm_username: null, statsfm_taste: null })
    expect(pullHistory).not.toHaveBeenCalled()
  })
})
