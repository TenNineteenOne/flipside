/** ensureCurrentChallenge on the real schema: the one row per user and week, a lost race, a failed read (#175). */
import { afterEach, expect, it } from "vitest"
import { admin, cleanup, countingClient, kit, newUser } from "@/lib/feed-queue/check-kit"
import { ensureCurrentChallenge, getISOWeekStart, pickWeeklyTemplate } from "./engine"

afterEach(cleanup)

const now = new Date("2026-10-21T12:00:00Z")
const week = getISOWeekStart(now) // 2026-10-19
const rowsOf = async (userId: string) => (await admin.from("user_challenges").select("*").eq("user_id", userId)).data ?? []
const insert = async (userId: string, fields: Record<string, unknown>) => {
  const { data, error } = await admin.from("user_challenges").insert({ user_id: userId, week_start: week, ...fields }).select("*").single()
  if (error) throw new Error(error.message)
  return data
}

it("creates this week's row once and returns the same challenge on reload", async () => {
  const u = await newUser()
  const first = await ensureCurrentChallenge(countingClient(), u.id, now)
  const again = await ensureCurrentChallenge(countingClient(), u.id, now)
  const rows = await rowsOf(u.id)
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ week_start: week, challenge_key: pickWeeklyTemplate(week).key, progress: 0 })
  expect(again?.key).toBe(first?.key)
})

it("a failed read throws instead of hiding the line unlogged, and writes nothing", async () => {
  const u = await newUser()
  kit.failing({ table: "user_challenges", method: "GET" })
  await expect(ensureCurrentChallenge(countingClient(), u.id, now)).rejects.toThrow("user_challenges read failed")
  expect(kit.requests.map((r) => r.method)).toEqual(["GET"])
  expect(await rowsOf(u.id)).toEqual([])
})

it("an existing row is returned as stored", async () => {
  const u = await newUser()
  await insert(u.id, { challenge_key: "thumbs_up_deep", target_count: 7, progress: 2 })
  expect(await ensureCurrentChallenge(countingClient(), u.id, now)).toMatchObject({ key: "thumbs_up_deep", target: 7, progress: 2 })
  expect(await rowsOf(u.id)).toHaveLength(1)
})

it("losing a concurrent assign (23505) returns the winner's row, not null", async () => {
  const u = await newUser()
  const pick = pickWeeklyTemplate(week)
  let winner: { id: string } | undefined
  // The other request's insert lands between this one's read and its insert.
  kit.before({ table: "user_challenges", method: "POST" }, async () => void (winner = await insert(u.id, { challenge_key: pick.key, target_count: pick.target })))
  const got = await ensureCurrentChallenge(countingClient(), u.id, now)
  expect(got).toMatchObject({ id: winner!.id, weekStart: week, progress: 0 })
  expect(await rowsOf(u.id)).toHaveLength(1)
})

it("assigning reads and writes only user_challenges", async () => {
  const u = await newUser()
  await ensureCurrentChallenge(countingClient(), u.id, now)
  expect(new Set(kit.requests.map((r) => r.table))).toEqual(new Set(["user_challenges"])) // the table set is the promise
})

it("a stored key with no template still returns the row, with template null", async () => {
  const u = await newUser()
  await insert(u.id, { challenge_key: "thumbs_up_adjacent", target_count: 4, progress: 1 })
  expect(await ensureCurrentChallenge(countingClient(), u.id, now)).toMatchObject({ key: "thumbs_up_adjacent", progress: 1, template: null })
})
