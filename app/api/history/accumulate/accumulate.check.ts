/** "Sync now" on the real schema: the atomic cooldown claim, what a sync writes, and what it leaves for after the response (#175 F22). */
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { admin, call, cleanup, kit, newUser, type U } from "@/lib/feed-queue/check-kit"
import { POST } from "./route"

// check-setup fakes the pull for every check; this one needs the real one. Last.fm's history is the outside source.
vi.mock("@/lib/history/pull", async (orig) => orig())
// A plain function: a rejecting vi.fn() is reported as an unhandled error by vitest.
const lastfm = vi.hoisted(() => ({ answer: async (_u: string): Promise<unknown[]> => [], asked: [] as string[] }))
vi.mock("@/lib/history/lastfm", () => ({ fetchLastfmPlays: (u: string) => (lastfm.asked.push(u), lastfm.answer(u)) }))

const OLD = "2026-01-01T00:00:00.000Z"
beforeEach(() => { lastfm.asked.length = 0 })
afterEach(cleanup)

const sync = () => call(POST, "POST", "/api/history/accumulate", { source: "lastfm" })
const user = async (u: U) => (await admin.from("users").select("*").eq("id", u.id).single()).data!
const listens = async (u: U) => (await admin.from("listened_artists").select("*").eq("user_id", u.id)).data!
const connected = () => newUser({ lastfm_username: "nick", last_accumulated_lastfm_at: OLD })

it("two requests at once run ONE sync; the other gets the 429", async () => {
  const u = await connected()
  lastfm.answer = async () => [{ name: `${u.tag}-Fav`, plays: 400 }]
  let second: Awaited<ReturnType<typeof sync>> | undefined
  // The other tab's whole request lands just before this one claims the cooldown.
  kit.before({ table: "users", method: "PATCH" }, async () => (second = await sync()))
  const first = await sync()
  expect([first.status, second?.status].sort()).toEqual([200, 429])
  expect(lastfm.asked).toHaveLength(1)
  expect(await listens(u)).toHaveLength(1)
})

it("a username changed mid-sync is not reported as a success, and nothing is saved for the old one", async () => {
  const u = await connected()
  lastfm.answer = async () => {
    await admin.from("users").update({ lastfm_username: "other" }).eq("id", u.id)
    return [{ name: `${u.tag}-Fav`, plays: 400 }]
  }
  expect((await sync()).status).toBe(409)
  expect(kit.background).toHaveLength(0)
  expect((await user(u)).lastfm_taste).toBeNull()
  expect(await listens(u)).toEqual([])
})

it("a failed sync leaves a 1-minute wait, not a free retry", async () => {
  const u = await connected()
  lastfm.answer = async () => { throw new Error("boom") }
  const res = await sync()
  expect(res.status).toBe(502)
  expect(res.body).toMatchObject({ error: "Last.fm isn't answering. Try again in a few minutes.", history: { error: "unavailable" } })
  const waitMs = Date.parse((await user(u)).last_accumulated_lastfm_at) + 15 * 60_000 - Date.now()
  expect(waitMs).toBeGreaterThan(50_000)
  expect(waitMs).toBeLessThanOrEqual(60_000)
  const again = await sync()
  expect(again.status).toBe(429)
  expect(lastfm.asked).toHaveLength(1)
})

it("answers with the new status and leaves the slow half for after the response", async () => {
  const u = await connected()
  kit.lastfm.enrichment.set(`${u.tag}-fav`, null) // Last.fm does not know the name: it stays name-only
  lastfm.answer = async () => [{ name: `${u.tag}-Fav`, plays: 400 }]
  const res = await sync()
  expect(res.body).toMatchObject({ history: { at: expect.any(String), count: 1 } })
  expect((await user(u)).lastfm_taste).toMatchObject({ count: 1, liked: [{ plays: 400 }] })
  expect(await listens(u)).toMatchObject([{ lastfm_artist_name: `${u.tag}-Fav`, play_count: 400, id_resolution_attempted_at: null }])
  await kit.runBackground()
  expect((await listens(u))[0].id_resolution_attempted_at).not.toBeNull()
})
