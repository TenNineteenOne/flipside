/** QueueWriter's rules inside one run, on the real schema: one row per artist, what a write may not undo, the run's clock, failures (#288). */
import { afterEach, expect, it, vi } from "vitest"
import { admin, cleanup, countingClient, kit, newUser, seedRows, type Spec, type U } from "./check-kit"
import type { ScoredArtist } from "@/lib/recommendation/types"
import { QueueWriter } from "./writer"

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

const item = (u: U, key: string, score = 0.5, from = "x") =>
  ({ artist: { id: u.ids[key], name: `${u.tag}-${key}` }, score, why: { sourceArtists: [from], genres: [], friendBoost: [] }, source: "test" }) as unknown as ScoredArtist
const rowOf = async (u: U, key: string) => (await admin.from("recommendation_cache").select("*").eq("user_id", u.id).eq("artist_id", u.ids[key]).maybeSingle()).data
/** `waiting` artists already queued for the user, `fresh` ones the user has no row for yet. */
async function setup(waiting: Spec[], fresh: Spec[]) {
  const u = await newUser()
  if (waiting.length) await seedRows(u, waiting)
  if (fresh.length) await seedRows(u, fresh, { only: "by" })
  const writer = new QueueWriter(countingClient(), u.id, "test")
  return { u, writer }
}

it("an artist that comes twice gets one row: the best score, and the first of two equal ones", async () => {
  const { u, writer } = await setup([], [{ key: "a" }])
  expect(await writer.write([item(u, "a", 0.2, "low"), item(u, "a", 0.6, "best"), item(u, "a", 0.6, "later"), item(u, "a", 0.4, "mid")])).toBe(1)
  expect(await rowOf(u, "a")).toMatchObject({ score: 0.6, why: { sourceArtists: ["best"] } })
})

it("an artist this run inserted or re-wrote is not written again", async () => {
  const { u, writer } = await setup([{ key: "waiting", score: 0.1 }], [{ key: "new" }])
  expect(await writer.write([item(u, "new"), item(u, "waiting")])).toBe(1)
  expect([writer.has(u.ids.new), writer.has(u.ids.waiting), writer.requeued]).toEqual([true, true, 1]) // has() takes the artist id
  expect(await writer.write([item(u, "new", 0.9), item(u, "waiting", 0.9)])).toBe(0)
  expect([(await rowOf(u, "new"))!.score, (await rowOf(u, "waiting"))!.score, writer.requeued]).toEqual([0.5, 0.5, 1])
})

it("a dismissed artist is left alone, however long ago it was met", async () => {
  const { u, writer } = await setup([{ key: "dismissed", seen: -400, skip: -400, score: 0.1 }], [])
  const before = await rowOf(u, "dismissed")
  expect(await writer.write([item(u, "dismissed", 0.9)])).toBe(0)
  expect(await rowOf(u, "dismissed")).toEqual(before)
})

it("an insert names neither seen_at nor skip_at, so it can't undo a rating given since the read", async () => {
  const { u, writer } = await setup([], [{ key: "a" }])
  const seen = new Date(Date.now() - 1000).toISOString()
  // The rating lands after the writer read "no row" and before its insert.
  kit.before({ table: "recommendation_cache", method: "POST" }, async () => {
    const { error } = await admin.from("recommendation_cache").insert({ user_id: u.id, artist_id: u.ids.a, artist_data: { id: u.ids.a, name: "x" }, score: 0.1, expires_at: new Date(Date.now() + 1e6).toISOString(), seen_at: seen })
    expect(error).toBeNull()
  })
  await writer.write([item(u, "a")])
  expect(Date.parse((await rowOf(u, "a"))!.seen_at)).toBe(Date.parse(seen))
})

it("every row carries the time the writer was opened, not the time of the write", async () => {
  const { u, writer } = await setup([{ key: "waiting" }], [{ key: "new" }])
  const opened = Date.now()
  kit.before({ table: "recommendation_cache", method: "GET" }, () => new Promise((r) => setTimeout(r, 30)))
  await writer.write([item(u, "new"), item(u, "waiting")])
  for (const key of ["new", "waiting"]) {
    const row = (await rowOf(u, key))!
    expect(Date.parse(row.created_at)).toBeLessThanOrEqual(opened)
    expect(Date.parse(row.expires_at) - Date.parse(row.created_at)).toBe(30 * 86_400_000)
  }
})

it("artists whose insert failed are not remembered: a later write in the run may try them again", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  const { u, writer } = await setup([], [{ key: "a" }])
  kit.failing({ table: "recommendation_cache", method: "POST" })
  expect([await writer.write([item(u, "a")]), writer.failed, writer.has(u.ids.a)]).toEqual([0, true, false])
  expect(await rowOf(u, "a")).toBeNull()
  kit.fails.length = 0
  expect(await writer.write([item(u, "a")])).toBe(1)
})

it("requeued adds up over the writes of a run", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {})
  const { u, writer } = await setup([{ key: "a" }, { key: "b" }, { key: "c" }], [])
  await writer.write([item(u, "a"), item(u, "b")])
  await writer.write([item(u, "c")])
  expect(writer.requeued).toBe(3)
  expect(log).toHaveBeenLastCalledWith("[engine] rewritten source=test resurfaced=0 requeued=1")
})
