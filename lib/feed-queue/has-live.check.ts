/** FeedQueue.hasLive on real rows (#349): is there a Feed that load() would show? An outage must never swap that for strangers. */
import { afterEach, describe, expect, it, vi } from "vitest"
import { admin, cleanup, countingClient, kit, newUser, seedRows, type U } from "./check-kit"
import { FeedQueue } from "@/lib/feed-queue"

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

const has = (u: U) => new FeedQueue(countingClient(), u.id).hasLive()
const list = (u: U, keys: string[]) => admin.from("users").update({ feed_artist_ids: keys.map((k) => u.ids[k]) }).eq("id", u.id)

describe("FeedQueue.hasLive", () => {
  it("nothing queued, nothing listed: no", async () => {
    expect(await has(await newUser())).toBe(false)
  })

  it("a live waiting row: yes; one that is rated, or expired and not listed: no", async () => {
    const u = await newUser()
    await seedRows(u, [{ key: "w", expires: 5 }])
    expect(await has(u)).toBe(true)
    await admin.from("recommendation_cache").update({ seen_at: new Date().toISOString() }).eq("user_id", u.id)
    expect(await has(u)).toBe(false)
    const e = await newUser()
    await seedRows(e, [{ key: "x", created: -5, expires: -1 }])
    expect(await has(e)).toBe(false)
  })

  it("a listed card whose row expired (the nightly job expires unseen rows after 3 days) is still a Feed: yes", async () => {
    const u = await newUser()
    await seedRows(u, [{ key: "l", created: -5, expires: -1 }])
    await list(u, ["l"])
    expect(await has(u)).toBe(true)
  })

  it("a listed card the person rated is still on screen: yes", async () => {
    const u = await newUser()
    await seedRows(u, [{ key: "r", created: -2, seen: -1 }])
    await list(u, ["r"])
    expect(await has(u)).toBe(true)
  })

  it("a failed read counts as yes, whichever read fails", async () => {
    const u = await newUser()
    kit.failing({ table: "users", method: "GET" })
    expect(await has(u)).toBe(true)
    kit.reset()
    kit.failing({ table: "recommendation_cache", method: "GET" })
    expect(await has(u)).toBe(true)
  })
})

const waiting = (u: U) => new FeedQueue(countingClient(), u.id).hasWaiting()

describe("FeedQueue.hasWaiting: an unrated card the Feed shows (a kept queue is worth keeping unchanged)", () => {
  it("nothing queued: no; a live waiting row: yes; one rated or dismissed: no", async () => {
    expect(await waiting(await newUser())).toBe(false)
    const u = await newUser()
    await seedRows(u, [{ key: "w", expires: 5 }])
    expect(await waiting(u)).toBe(true)
    await admin.from("recommendation_cache").update({ skip_at: new Date().toISOString() }).eq("user_id", u.id)
    expect(await waiting(u)).toBe(false)
    const r = await newUser()
    await seedRows(r, [{ key: "r", seen: -1 }])
    expect(await waiting(r)).toBe(false)
  })

  it("a list of only rated cards: no (hasLive says yes); a listed unrated card, expired or not: yes", async () => {
    const u = await newUser()
    await seedRows(u, [{ key: "a", created: -2, seen: -1 }, { key: "b", created: -2, seen: -1 }])
    await list(u, ["a", "b"])
    expect([await has(u), await waiting(u)]).toEqual([true, false])
    const e = await newUser()
    await seedRows(e, [{ key: "a", created: -5, seen: -1 }, { key: "l", created: -5, expires: -1 }])
    await list(e, ["a", "l"])
    expect(await waiting(e)).toBe(true)
  })

  it("a failed read counts as yes, whichever read fails", async () => {
    const u = await newUser()
    kit.failing({ table: "users", method: "GET" })
    expect(await waiting(u)).toBe(true)
    kit.reset()
    kit.failing({ table: "recommendation_cache", method: "GET" })
    expect(await waiting(u)).toBe(true)
  })
})
