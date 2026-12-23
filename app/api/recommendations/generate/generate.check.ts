/** Generate's answers to what the database says (a deleted account, a failed read), and the colour pass's writes, on the real schema (#222, #349, #175 F-G). */
import { afterEach, expect, it, vi } from "vitest"
import { admin, call, cleanup, kit, newUser, seedRows } from "@/lib/feed-queue/check-kit"
import { runColorPass } from "@/lib/recommendation/refresh-feed"
import { createServiceClient } from "@/lib/supabase/server"
import { POST } from "./route"

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

const generate = () => call(POST, "POST", "/api/recommendations/generate")
const IMG = "https://img.example.com/x.jpg"

it("a missing user row answers 401 first (deleted account, #222), though the queue count runs alongside it", async () => {
  const u = await newUser()
  await seedRows(u, Array.from({ length: 60 }, (_, i) => ({ key: `r${i}` })), { mirror: false })
  await admin.from("users").delete().eq("id", u.id)
  expect((await generate()).status).toBe(401)
  expect(kit.requests.filter((r) => r.method !== "GET" && r.method !== "HEAD")).toEqual([]) // no build, no stamp
})

it('a failed user read is a server error (500), not "User not found" (#349), and nothing is stamped', async () => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  const u = await newUser()
  kit.failing({ table: "users", method: "GET" })
  expect(await generate()).toEqual({ status: 500, body: { error: "An unexpected error occurred" } })
  expect((await admin.from("users").select("last_generated_at").eq("id", u.id).single()).data!.last_generated_at).toBeNull()
})

it("an unreadable colour map skips extraction instead of refetching every image", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  const u = await newUser()
  await seedRows(u, [{ key: "a", image: IMG }, { key: "b", image: IMG }, { key: "c", image: IMG }])
  kit.failing({ table: "artists", method: "GET" })
  await runColorPass(createServiceClient(), u.id)
  const rows = (await admin.from("recommendation_cache").select("artist_data").eq("user_id", u.id)).data!
  expect(rows.some((r) => r.artist_data.artist_color)).toBe(false)
  const arts = (await admin.from("artists").select("artist_color").in("id", Object.values(u.ids))).data!
  expect(arts.every((a) => a.artist_color === null)).toBe(true) // the stub extractor would have stored #336699
})

it("stores the artist's colour of now on its rows, the default one too, and writes no row that has it", async () => {
  const u = await newUser()
  await seedRows(u, ["same", "changed", "none", "default"].map((key) => ({ key })))
  const colours: Record<string, [string | null, string]> = { same: ["#111111", "#111111"], changed: ["#111111", "#222222"], none: [null, "#333333"], default: [null, "#8b5cf6"] }
  for (const [key, [onRow, onArtist]] of Object.entries(colours)) {
    await admin.from("recommendation_cache").update({ artist_data: { id: u.ids[key], name: `${u.tag}-${key}`, ...(onRow && { artist_color: onRow }) } }).eq("user_id", u.id).eq("artist_id", u.ids[key])
    await admin.from("artists").update({ artist_color: onArtist }).eq("id", u.ids[key])
  }
  kit.clearCounts()
  await runColorPass(createServiceClient(), u.id)
  for (const [key, [, onArtist]] of Object.entries(colours)) {
    const row = (await admin.from("recommendation_cache").select("artist_data").eq("user_id", u.id).eq("artist_id", u.ids[key]).single()).data!
    expect([key, row.artist_data.artist_color]).toEqual([key, onArtist])
  }
  expect(kit.counts("recommendation_cache")["recommendation_cache PATCH"]).toBe(3) // the count is the promise: "same" is not written
})
