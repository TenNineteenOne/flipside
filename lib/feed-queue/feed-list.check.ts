/** The saved Feed list and the unit-test promises that move onto the real schema: what load() saves, keeps and throws (#288, #284). */
import { randomUUID } from "node:crypto"
import { afterEach, expect, it, vi } from "vitest"
import { admin, cleanup, countingClient, kit, listOf, named, newUser, seedRows, type Spec, type U } from "./check-kit"
import { FeedQueue } from "@/lib/feed-queue"

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

const queue = (u: U) => new FeedQueue(countingClient(), u.id)
const many = (n: number, f: (i: number) => Partial<Spec> = () => ({})): Spec[] => Array.from({ length: n }, (_, i) => ({ key: `r${String(i).padStart(2, "0")}`, ...f(i) }))
const keys = (from: number, n: number) => Array.from({ length: n }, (_, i) => `r${String(from + i).padStart(2, "0")}`)
const setList = (u: U, list: string[]) => admin.from("users").update({ feed_artist_ids: list.map((k) => u.ids[k]) }).eq("id", u.id)
const touch = (u: U, key: string, fields: Record<string, unknown>) => admin.from("recommendation_cache").update(fields).eq("user_id", u.id).eq("artist_id", u.ids[key])
const now = () => new Date().toISOString()

it("a listed artist stays on the list rated, dismissed or expired; only the unrated ones are shown", async () => {
  const u = await newUser()
  await seedRows(u, many(20))
  await queue(u).load()
  await touch(u, "r00", { seen_at: now() })
  await touch(u, "r01", { skip_at: now() })
  await touch(u, "r02", { expires_at: new Date(Date.now() - 1000).toISOString() })
  const feed = await queue(u).load()
  expect(named(u, feed.cards.map((c) => c.id))).toEqual(keys(0, 20))
  expect(named(u, feed.unrated.map((c) => c.id))).toEqual(keys(2, 18))
})

it("an artist whose row was deleted frees its place, even when others come back; the changed list is saved", async () => {
  const u = await newUser()
  await seedRows(u, many(39))
  await queue(u).load()
  await admin.from("recommendation_cache").delete().eq("user_id", u.id).in("artist_id", keys(0, 9).map((k) => u.ids[k]))
  const feed = await queue(u).load()
  expect(named(u, feed.ids)).toEqual([...keys(9, 11), ...keys(20, 9)])
  expect(await listOf(u)).toEqual(named(u, feed.ids)) // still 20 long, but not the same 20
})

it("a saved list that became empty is filled and saved again", async () => {
  const u = await newUser()
  await seedRows(u, many(20))
  await setList(u, [])
  const feed = await queue(u).load()
  expect(named(u, feed.ids)).toEqual(keys(0, 20))
  expect(await listOf(u)).toEqual(keys(0, 20))
})

it("a user with no row gets an empty Feed, not an error", async () => {
  expect((await new FeedQueue(countingClient(), randomUUID()).load()).ids).toEqual([])
})

it("after the list is reset, the next read starts a new one from what is queued then", async () => {
  const u = await newUser()
  await seedRows(u, many(20))
  await queue(u).load()
  await queue(u).replacing("replace now", Date.now(), true)
  await seedRows(u, [{ key: "n1", score: 0.5 }, { key: "n2", score: 0.4 }])
  const feed = await queue(u).load()
  expect([named(u, feed.ids), feed.filling]).toEqual([["n1", "n2"], true])
})

it("a Regenerate that wrote resets the list and nothing else on the users row: no cooldown (#175 S1)", async () => {
  const u = await newUser({ last_generated_at: "2026-10-01T00:00:00Z", playlist_requested_at: "2026-10-01T00:00:00Z" })
  await seedRows(u, many(2))
  await setList(u, ["r00"])
  const read = async () => (await admin.from("users").select("*").eq("id", u.id).single()).data
  const before = await read()
  await queue(u).replacing("replace now", Date.now(), true)
  expect(await read()).toEqual({ ...before, feed_artist_ids: null })
})

it.each([
  ["replace now", true, true],
  ["replace now", false, false],
  ["replace if full", true, false],
  ["append", true, false],
] as const)("%s, blocking part wrote: %s: the old queue is set aside at once (and says so) only for a Regenerate that wrote", async (mode, wrote, replaced) => {
  const u = await newUser()
  await seedRows(u, many(3))
  await setList(u, keys(0, 3))
  const since = Date.now() + 1000 // the old rows were written before the build began
  expect((await queue(u).replacing(mode, since, wrote)).replaced).toBe(replaced)
  const { data } = await admin.from("recommendation_cache").select("expires_at").eq("user_id", u.id)
  expect([await listOf(u), data!.every((r) => Date.parse(r.expires_at) > Date.now())]).toEqual(replaced ? [null, false] : [keys(0, 3), true])
})

it("a row without a name is never a card: in the reserve it takes no place, on the list it keeps the one it has", async () => {
  const u = await newUser()
  await seedRows(u, many(22))
  await setList(u, keys(0, 19))
  for (const k of ["r04", "r19"]) await touch(u, k, { artist_data: { id: u.ids[k] } }) // r04 is listed, r19 is the best of the reserve
  const feed = await queue(u).load()
  expect(named(u, feed.ids)).toEqual([...keys(0, 19), "r20"])
  expect(named(u, feed.cards.map((c) => c.id))).toEqual(named(u, feed.ids).filter((k) => k !== "r04"))
})

it("a listed artist without a card does not count as unrated: with 7 others left, a new list starts", async () => {
  const u = await newUser()
  await seedRows(u, many(25, (i) => ({ bare: i === 15 })))
  await setList(u, keys(0, 20))
  await admin.from("recommendation_cache").update({ seen_at: now() }).eq("user_id", u.id).in("artist_id", keys(0, 12).map((k) => u.ids[k]))
  expect(named(u, (await queue(u).load()).ids)).toEqual([...keys(12, 3), ...keys(16, 9)])
})

it("never shows an artist without a preview, baked or cached", async () => {
  const u = await newUser()
  await seedRows(u, [{ key: "none", score: 0.9, bare: true }, { key: "dead", score: 0.8 }, { key: "ok", score: 0.1 }])
  await touch(u, "dead", { artist_data: { id: u.ids.dead, name: `${u.tag}-dead`, popularity: 30, topTracks: [{ id: "1", name: "S", previewUrl: null }] } })
  expect(named(u, (await queue(u).load()).ids)).toEqual(["ok"])
})

it("throws when the saved list can't be read, instead of making up another one", async () => {
  const u = await newUser()
  await seedRows(u, many(2))
  kit.failing({ table: "users", method: "GET" })
  await expect(queue(u).load()).rejects.toThrow("feed list read failed")
  expect(await listOf(u)).toBeNull()
})

it("a failed queue read throws the database's own error, with its code", async () => {
  const u = await newUser()
  kit.failing({ table: "recommendation_cache", method: "GET" })
  expect(await queue(u).load().catch((e) => e)).toMatchObject({ code: "XX000", message: "injected failure" })
})

it("a colour job that throws is logged, never thrown into the background work", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {})
  const u = await newUser()
  await seedRows(u, many(3, () => ({ image: "https://img.example.com/x.jpg" })))
  await expect(queue(u).paint(() => Promise.reject(new Error("bad image")))).resolves.toBeNull()
  expect(log).toHaveBeenCalledWith("[generate] decoration-task failed", expect.any(Error))
})

it("a colour that can't be stored is logged with its artist, never thrown, and the other rows still get theirs", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {})
  const u = await newUser()
  await seedRows(u, many(2))
  kit.failing({ table: "recommendation_cache", method: "PATCH", has: u.ids.r00 })
  await expect(queue(u).paint(async (rows) => new Map(rows.map((r) => [r.artist_id, "#123456"])))).resolves.toBeNull()
  expect(log.mock.calls).toEqual([[`[feed-queue] colour write failed id=${u.ids.r00} err=injected failure`]])
  const { data } = await admin.from("recommendation_cache").select("artist_data").eq("user_id", u.id).eq("artist_id", u.ids.r01).single()
  expect((data!.artist_data as { artist_color?: string }).artist_color).toBe("#123456")
})

// #284: the preview cache can't be read
it("a full list with a card left out is not filling: no build is adding to it", async () => {
  const u = await newUser()
  await seedRows(u, many(20, (i) => ({ bare: i === 0 })))
  await setList(u, keys(0, 20))
  kit.failing({ table: "artist_tracks_cache", method: "GET" })
  const feed = await queue(u).load()
  expect([feed.cards.length, feed.filling]).toEqual([19, false])
  expect(await listOf(u)).toEqual(keys(0, 20)) // nothing shortened from a partial read
})

it("an unreadable preview cache is an error only when nothing can be shown", async () => {
  const u = await newUser()
  await seedRows(u, [{ key: "bare", bare: true }])
  await setList(u, ["bare"])
  kit.failing({ table: "artist_tracks_cache", method: "GET" })
  await expect(queue(u).load()).rejects.toThrow("read failed")
})
