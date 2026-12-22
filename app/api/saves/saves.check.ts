/** Saves on the real schema: only a brand-new save credits the weekly challenge, also when two tabs save at once (#349). */
import { afterEach, expect, it } from "vitest"
import { admin, call, cleanup, kit, newUser, seedRows } from "@/lib/feed-queue/check-kit"
import { getISOWeekStart } from "@/lib/challenges/engine"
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
