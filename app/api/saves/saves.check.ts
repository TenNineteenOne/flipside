/** Saves on the real schema: the name stored with a save (#175 F21, #288), failures that never fail it, and only a brand-new save credits the weekly challenge, also when two tabs save at once (#349). */
import { randomUUID } from "node:crypto"
import { afterEach, expect, it, vi } from "vitest"
import { admin, call, cleanup, kit, newUser, seedRows } from "@/lib/feed-queue/check-kit"
import { getISOWeekStart } from "@/lib/challenges/engine"
import { FeedQueue } from "@/lib/feed-queue"
import { POST as save } from "./route"

afterEach(cleanup)

async function saveWeek() {
  const u = await newUser()
  await seedRows(u, [{ key: "card" }])
  // A save challenge this week, whatever the rotation picks today.
  const { error } = await admin.from("user_challenges").insert({ user_id: u.id, challenge_key: "save_eight", week_start: getISOWeekStart(), target_count: 8 })
  if (error) throw new Error(error.message)
  const progress = async () => (await admin.from("user_challenges").select("progress").eq("user_id", u.id).single()).data!.progress
  return { u, progress, saveCard: () => call(save, "POST", "/api/saves", { artistId: u.ids.card }) }
}

it("a re-save does not credit the challenge again", async () => {
  const { progress, saveCard } = await saveWeek()
  expect((await saveCard()).status).toBe(200)
  expect((await saveCard()).status).toBe(200)
  expect(await progress()).toBe(1)
})

it("two saves of one artist at once credit the challenge once", async () => {
  const { u, progress, saveCard } = await saveWeek()
  let second: Awaited<ReturnType<typeof saveCard>> | undefined
  // The other tab's whole save lands just before this one writes its row.
  kit.before({ table: "saves", method: "POST" }, async () => (second = await saveCard()))
  const first = await saveCard()
  expect([first.status, second?.status]).toEqual([200, 200])
  expect((await admin.from("saves").select("artist_id").eq("user_id", u.id)).data).toHaveLength(1)
  expect(await progress()).toBe(1)
})

const savesOf = async (userId: string) => (await admin.from("saves").select("artist_id, artist_name").eq("user_id", userId)).data ?? []

it("a save stores the name on `artists`, not the queue row's copy, and takes the card off the Feed", async () => {
  const u = await newUser()
  await seedRows(u, [{ key: "card" }])
  await admin.from("recommendation_cache").update({ artist_data: { name: "Feed Name" } }).eq("user_id", u.id)
  expect((await call(save, "POST", "/api/saves", { artistId: u.ids.card })).status).toBe(200)
  expect(await savesOf(u.id)).toEqual([{ artist_id: u.ids.card, artist_name: `${u.tag}-card` }])
  expect((await admin.from("recommendation_cache").select("seen_at").eq("user_id", u.id).single()).data!.seen_at).toEqual(expect.any(String))
})

it("an artist outside the queue has its name too", async () => {
  const u = await newUser()
  const id = randomUUID()
  await admin.from("artists").insert({ id, name: `${u.tag}-out`, name_lower: `${u.tag}-out` })
  expect(await call(save, "POST", "/api/saves", { artistId: id })).toEqual({ status: 200, body: { success: true, saved: true, playlistId: null } })
  expect(await savesOf(u.id)).toEqual([{ artist_id: id, artist_name: `${u.tag}-out` }])
})

it("a name that can't be read never fails the save", async () => {
  const u = await newUser()
  await seedRows(u, [{ key: "card" }])
  kit.failing({ table: "artists", method: "GET" })
  expect((await call(save, "POST", "/api/saves", { artistId: u.ids.card })).status).toBe(200)
  expect(await savesOf(u.id)).toEqual([{ artist_id: u.ids.card, artist_name: null }])
})

it("a card that cannot be marked met is logged, and the save still counts", async () => {
  const u = await newUser()
  await seedRows(u, [{ key: "card" }])
  const log = vi.spyOn(console, "error").mockImplementation(() => {})
  kit.failing({ table: "recommendation_cache", method: "PATCH" })
  expect((await call(save, "POST", "/api/saves", { artistId: u.ids.card })).status).toBe(200)
  expect(await savesOf(u.id)).toHaveLength(1)
  expect(log).toHaveBeenCalledWith(expect.stringContaining("[saves] seen_at err="))
  log.mockRestore()
})

it("still credits when the challenge row cannot be read (#249)", async () => {
  const { progress, saveCard } = await saveWeek()
  kit.failing({ table: "user_challenges", method: "GET" })
  expect((await saveCard()).status).toBe(200)
  expect(await progress()).toBe(1)
})

it("a failed save write fails the save and credits nothing (T11, #313)", async () => {
  const { u, progress, saveCard } = await saveWeek()
  vi.spyOn(console, "error").mockImplementation(() => {})
  kit.failing({ table: "saves", method: "POST" })
  expect((await saveCard()).status).toBe(500)
  expect(await savesOf(u.id)).toEqual([])
  expect(await progress()).toBe(0)
})

it("an rpc failure never fails the save", async () => {
  const { u, progress, saveCard } = await saveWeek()
  vi.spyOn(console, "error").mockImplementation(() => {})
  kit.failing({ table: "rpc/rpc_increment_challenge_progress" })
  expect((await saveCard()).status).toBe(200)
  expect(await savesOf(u.id)).toHaveLength(1)
  expect(await progress()).toBe(0)
})

it("a markSeen that throws still lets the challenge credit finish before the answer", async () => {
  const { progress, saveCard } = await saveWeek()
  vi.spyOn(console, "error").mockImplementation(() => {})
  const seen = vi.spyOn(FeedQueue.prototype, "markSeen").mockRejectedValue(new Error("network"))
  try {
    await expect(saveCard()).rejects.toThrow("network") // the route still fails, but only after the credit
    expect(await progress()).toBe(1)
  } finally {
    seen.mockRestore()
  }
})
