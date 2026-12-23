/**
 * What the Feed queue does TODAY, on the real schema (#288, design steps 1 and 2).
 * The results in recorded/feed-queue.json are the behaviour to keep; all but the genre change (#294) were produced
 * by the code FeedQueue replaced. The fixes since (#285), each of which changed only the results that had recorded its fault:
 *   F1 done (#294): a genre change leaves the queue alone   F2 done: the weekly job retries after an outage
 *   F3 done: Regenerate reaches its restore      F4 done: Settings saves nothing on open (journey settings-retired-genre)
 *   F5 done: the cap counts only cards the Feed can show   #285 = the issue those came from
 * This file: reading the Feed, the 60-card cap, what the person does to a card, and the genre change.
 * feed-queue-build.check.ts: Regenerate, the weekly job and the races. feed-queue-nightly.check.ts: cron and paging.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { admin, call, cleanup, countingClient, kit, label, listOf, named, newUser, recorded, rowsOf, seedRows, type Spec, type U } from "./check-kit"
import { GET as readFeed } from "@/app/api/recommendations/route"
import { POST as generate } from "@/app/api/recommendations/generate/route"
import { POST as save, DELETE as unsave } from "@/app/api/saves/route"
import { POST as feedback } from "@/app/api/feedback/route"
import { DELETE as unthumb } from "@/app/api/feedback/[artistId]/route"
import { DELETE as returnToFeed } from "@/app/api/dismiss/[artistId]/route"
import { PATCH as settings } from "@/app/api/settings/route"
import { getHistoryPage } from "@/lib/history/query"
import { FeedQueue, listChangedSince } from "@/lib/feed-queue"

const rec = (name: string, actual: unknown) => recorded("feed-queue", name, actual)
afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

/** keys of the cards a Feed read answered with, in order. */
async function feedKeys(u: U): Promise<string[]> {
  const res = await call(readFeed, "GET", "/api/recommendations")
  expect(res.status).toBe(200)
  return named(u, (res.body as { recommendations: { id: string }[] }).recommendations.map((c) => c.id))
}
const rate = (u: U, keys: string[]) => admin.from("recommendation_cache").update({ seen_at: new Date().toISOString() }).eq("user_id", u.id).in("artist_id", keys.map((k) => u.ids[k]))
const many = (n: number, f: (i: number) => Partial<Spec> = () => ({})): Spec[] => Array.from({ length: n }, (_, i) => ({ key: `r${String(i).padStart(2, "0")}`, ...f(i) }))
const setList = (u: U, keys: string[] | null) => admin.from("users").update({ feed_artist_ids: keys && keys.map((k) => u.ids[k]) }).eq("id", u.id)
const lastGenerated = async (u: U) => label((await admin.from("users").select("last_generated_at").eq("id", u.id).single()).data!.last_generated_at, u.t0)

describe("row states: what a Feed read shows", () => {
  it("shows waiting rows only; expired, met and dismissed rows stay off", async () => {
    const u = await newUser()
    await seedRows(u, [
      { key: "waiting1", score: 0.9 },
      { key: "waiting2", score: 0.8 },
      { key: "expired", expires: -1, score: 0.95 },
      { key: "met", seen: -1, score: 0.99 },
      { key: "dismissed", seen: -1, skip: -1, score: 0.98 },
      // "unseen but dismissed" can't be made by today's code; a read still hides it (FeedQueue guards skip_at)
      { key: "skipOnly", skip: -1, score: 0.97 },
    ])
    const cards = await feedKeys(u)
    expect(kit.counts("artist_tracks_cache")).toEqual({}) // every row has its previews baked in: no tracks query
    rec("states: Feed read", { cards, list: await listOf(u), rows: await rowsOf(u) })
  })

  it("a listed row keeps its place after its expiry; a deleted row loses it", async () => {
    const u = await newUser()
    await seedRows(u, [{ key: "a", score: 0.9 }, { key: "b", score: 0.8 }, { key: "c", score: 0.7 }])
    await feedKeys(u) // list = a, b, c
    await admin.from("recommendation_cache").update({ expires_at: new Date(Date.now() - 1000).toISOString() }).eq("user_id", u.id).eq("artist_id", u.ids.a)
    const afterExpiry = await feedKeys(u)
    await admin.from("recommendation_cache").delete().eq("user_id", u.id).eq("artist_id", u.ids.b)
    const afterDelete = await feedKeys(u)
    rec("states: listed expiry and delete", { afterExpiry, afterDelete, list: await listOf(u) })
  })
})

describe("the saved list", () => {
  it("fills to 20 in queue order and stays put while rows are rated", async () => {
    const u = await newUser()
    await seedRows(u, many(25))
    const first = await feedKeys(u)
    const listAfterFirst = await listOf(u)
    await rate(u, ["r00", "r01", "r02", "r03", "r04"]) // 15 of 20 still unrated: a full list is stable
    const afterFiveRated = await feedKeys(u)
    expect(kit.counts("artist_tracks_cache")).toEqual({}) // an all-baked page makes no tracks query
    rec("list: fill and stability", { first, listAfterFirst, afterFiveRated, list: await listOf(u) })
  })

  it("starts a new list once fewer than 8 listed artists are unrated and a reserve exists", async () => {
    const u = await newUser()
    await seedRows(u, many(25))
    await feedKeys(u)
    await rate(u, many(13).map((s) => s.key)) // 7 of 20 unrated, 5 in the reserve
    const cards = await feedKeys(u)
    rec("list: new list from the unrated plus the reserve", { cards, list: await listOf(u) })
  })

  it("`keep` (the playlist button) never starts a new list", async () => {
    const u = await newUser()
    await seedRows(u, many(25))
    await feedKeys(u)
    await rate(u, many(13).map((s) => s.key))
    const feed = await new FeedQueue(countingClient(), u.id).load({ keep: true })
    rec("list: keep", { ids: named(u, feed.ids), unrated: named(u, feed.unrated.map((c) => c.id)), filling: feed.filling, list: await listOf(u) })
  })

  it("a list with fewer than 20 is filling and takes newcomers at its end", async () => {
    const u = await newUser()
    await seedRows(u, many(3))
    const before = await feedKeys(u)
    await seedRows(u, [{ key: "late", score: 0.1 }])
    const after = await feedKeys(u)
    rec("list: filling", { before, after, list: await listOf(u) })
  })

  it("Underground only hides unrated artists above popularity 50 at read time, listed or not", async () => {
    const u = await newUser({ fame_level: 0 })
    await seedRows(u, [{ key: "quiet1", pop: 30, score: 0.9 }, { key: "loud1", pop: 70, score: 0.8 }, { key: "quiet2", pop: 50, score: 0.7 }, { key: "loud2", pop: 51, score: 0.6 }])
    const cards = await feedKeys(u)
    await rate(u, ["loud1"]) // a rated loud artist stays visible in the list's cards (playlist), but never in the unrated Feed
    rec("list: underground", { cards, list: await listOf(u), after: await feedKeys(u) })
  })

  it("a partial preview read never saves a shortened list", async () => {
    const u = await newUser()
    await seedRows(u, [{ key: "baked1", score: 0.9 }, { key: "bare1", bare: true, score: 0.8 }, { key: "baked2", score: 0.7 }])
    kit.failing({ table: "artist_tracks_cache", method: "GET" })
    const cards = await feedKeys(u)
    rec("list: partial read", { cards, list: await listOf(u) })
  })

  it("a list reset between the read and the save is read again, up to 3 times", async () => {
    const u = await newUser()
    await seedRows(u, many(3))
    await feedKeys(u) // list saved: r00 r01 r02
    await seedRows(u, [{ key: "new1", score: 0.05 }]) // the next read changes the list, so it saves
    let resets = 0
    kit.before({ table: "users", method: "PATCH" }, async () => {
      resets++
      await admin.from("users").update({ feed_artist_ids: null }).eq("id", u.id)
    })
    const cards = await feedKeys(u)
    rec("list: reset mid-read", { cards, resets, list: await listOf(u) })
  })
})

describe("the 60-card cap on a normal build", () => {
  // A user with no seeds and no history gets the cold start, and an empty Last.fm answer reads as an outage (503). So a
  // build that gets PAST the gate answers 503 here, and one stopped by the gate 429; the gate is what is recorded.
  const cases: [string, { live?: number; extra?: Spec[]; fame?: number; replace?: boolean; failCount?: boolean }][] = [
    ["59 live rows pass", { live: 59 }],
    ["60 live rows stop at 429 before the cooldown is claimed", { live: 60 }],
    ["an expired row does not count", { live: 59, extra: [{ key: "gone", expires: -1 }] }],
    ["met and dismissed rows do not count", { live: 59, extra: [{ key: "met", seen: -1 }, { key: "dis", seen: -1, skip: -1 }] }],
    // D5 (F5): the Feed hides these, so stopping here would leave "Building your feed" on screen for good
    ["D5: 60 rows that Underground only hides do not count", { live: 60, fame: 0, extra: [] }],
    // D8: a failed count is logged and the build goes on
    ["D8: a failed count lets the build go on", { live: 60, failCount: true }],
    ["Regenerate skips the cap", { live: 60, replace: true }],
  ]
  it.each(cases)("%s", async (name, c) => {
    const u = await newUser(c.fame !== undefined ? { fame_level: c.fame } : {})
    await seedRows(u, [...many(c.live ?? 0, () => ({ pop: c.fame === 0 ? 70 : 30 })), ...(c.extra ?? [])])
    if (c.failCount) kit.failing({ table: "recommendation_cache", method: "HEAD" })
    const res = await call(generate, "POST", `/api/recommendations/generate${c.replace ? "?replace=true" : ""}`)
    await kit.runBackground()
    rec(`cap: ${name}`, { answer: res, lastGeneratedAt: await lastGenerated(u), unratedFeed: c.fame === 0 ? (await feedKeys(u)).length : undefined })
  })

  it.each([
    ["59 it can show and 30 it hides: a build may run", 59, 30, 503],
    ["60 it can show: full, whatever it hides", 60, 5, 429],
  ])("F5, Underground only: %s", async (_name, quiet, loud, status) => {
    const u = await newUser({ fame_level: 0 })
    // popularity 50 is the loudest it shows; a row without a number counts as quiet, as in the Feed
    await seedRows(u, [...many(quiet, () => ({ pop: 50 })), ...Array.from({ length: loud }, (_, i): Spec => ({ key: `loud${i}`, pop: 51 }))])
    for (const [key, popularity] of [["r00", undefined], ["r01", null], ["r02", 49.5]] as const) {
      await admin.from("recommendation_cache").update({ artist_data: { id: u.ids[key], name: `${u.tag}-${key}`, popularity } }).eq("user_id", u.id).eq("artist_id", u.ids[key])
    }
    expect((await call(generate, "POST", "/api/recommendations/generate")).status).toBe(status)
  })

  it("F5, Underground only: 60 hidden rows that score higher do not keep a card it can show off the Feed", async () => {
    const u = await newUser({ fame_level: 0 })
    await seedRows(u, [...many(60, () => ({ pop: 70, score: 0.9 })), { key: "quiet", pop: 30, score: 0.1 }])
    expect(await feedKeys(u)).toEqual(["quiet"])
  })

  it("a second build right after a failed one runs: the cooldown is given back (#256); after a good one it is kept (claimBuild check)", async () => {
    const u = await newUser()
    const first = await call(generate, "POST", "/api/recommendations/generate")
    await kit.runBackground() // the cooldown comes back once the failed build's background part ended
    const second = await call(generate, "POST", "/api/recommendations/generate")
    rec("cap: cooldown", { first, second, lastGeneratedAt: await lastGenerated(u) })
  })
})

describe("the build stamp and \"changed since\" (arch2 candidate 6)", () => {
  const stamp = async (u: U) => (await admin.from("users").select("last_generated_at").eq("id", u.id).single()).data!.last_generated_at as string | null

  it("claimBuild stamps once per window; release puts back only its own stamp", async () => {
    const u = await newUser()
    const q = new FeedQueue(admin, u.id)
    const t = Date.parse(new Date().toISOString())
    const claim = await q.claimBuild(30_000, t)
    expect(claim).not.toBeNull()
    expect(Date.parse((await stamp(u))!)).toBe(t)
    expect(await q.claimBuild(30_000, t + 1000)).toBeNull() // cooling
    const back = new Date(t - 86_400_000)
    await claim!.release(back)
    expect(Date.parse((await stamp(u))!)).toBe(back.getTime())

    // Someone pressed Regenerate after the claim: their stamp stays.
    const again = await q.claimBuild(30_000, t + 60_000)
    const theirs = new Date(t + 61_000).toISOString()
    await admin.from("users").update({ last_generated_at: theirs }).eq("id", u.id)
    await again!.release(back)
    expect(Date.parse((await stamp(u))!)).toBe(Date.parse(theirs))
  })

  it("changedSince reads the saved list: new artists change it, order and ratings do not, no list counts as changed", async () => {
    const u = await newUser()
    await seedRows(u, [{ key: "a" }, { key: "b" }, { key: "c" }])
    const [a, b, c] = ["a", "b", "c"].map((k) => u.ids[k])
    const changed = async (since: string[] | null) => (await FeedQueue.changedSince(admin, [{ id: u.id, since }])).has(u.id)
    await setList(u, null)
    expect(await changed([a, b])).toBe(true)
    await setList(u, ["a", "b"])
    expect([await changed([b, a]), await changed([a, b, c]), await changed([a]), await changed(null)]).toEqual([false, false, true, true])
    expect(listChangedSince([a, b], [a, b])).toBe(false)
  })

  it("loadWhole answers at once when no build is running", async () => {
    const u = await newUser({ last_generated_at: new Date(Date.now() - 3_600_000).toISOString() })
    await seedRows(u, [{ key: "a" }])
    const t = Date.now()
    expect((await new FeedQueue(admin, u.id).loadWhole()).filling).toBe(true)
    expect(Date.now() - t).toBeLessThan(1500)
  })
})

describe("what the person does to a card", () => {
  const actions: Record<string, (id: string) => Promise<unknown>> = {
    save: (id) => call(save, "POST", "/api/saves", { artistId: id }),
    like: (id) => call(feedback, "POST", "/api/feedback", { artistId: id, signal: "thumbs_up" }),
    pass: (id) => call(feedback, "POST", "/api/feedback", { artistId: id, signal: "thumbs_down" }),
    dismiss: (id) => call(feedback, "POST", "/api/feedback", { artistId: id, signal: "skip" }),
    returnToFeed: (id) => call(returnToFeed, "DELETE", `/api/dismiss/${id}`, undefined, { artistId: id }),
  }
  const states: Record<string, Spec[] | "missing"> = {
    live: [{ key: "card" }],
    expired: [{ key: "card", expires: -1 }],
    dismissed: [{ key: "card", seen: -1, skip: -1 }],
    missing: "missing", // the artist exists, its queue row does not (the nightly prune got there first)
  }
  const matrix = Object.keys(actions).flatMap((a) => Object.keys(states).map((s) => [a, s] as const))

  it.each(matrix)("%s on a %s row", async (action, state) => {
    const u = await newUser()
    const spec = states[state]
    await seedRows(u, spec === "missing" ? [{ key: "card" }] : spec)
    if (spec === "missing") await admin.from("recommendation_cache").delete().eq("user_id", u.id)
    const answer = await actions[action](u.ids.card)
    const fb = (await admin.from("feedback").select("signal, deleted_at").eq("user_id", u.id)).data ?? []
    const sv = (await admin.from("saves").select("artist_name").eq("user_id", u.id)).data ?? []
    const history = await getHistoryPage(countingClient(), u.id, { offset: 0, limit: 10 })
    // Known gap (#285 item 1): on a missing row the RPC updates zero rows without a word, so a
    // Dismiss is lost with a success reply, and a Like or Pass is stored but never reaches History.
    rec(`action: ${action} on a ${state} row`, {
      answer: named(u, answer),
      row: (await rowsOf(u)).card ?? "gone",
      feedback: fb.map((f) => `${f.signal}${f.deleted_at ? " (undone)" : ""}`),
      saves: sv.length,
      inHistory: history.history.map((h) => h.signal),
    })
  })

  it("Undo of a like keeps the queue row seen", async () => {
    const u = await newUser()
    await seedRows(u, [{ key: "card" }, { key: "waiting" }])
    await actions.like(u.ids.card)
    const undo = await call(unthumb, "DELETE", `/api/feedback/${u.ids.card}`, undefined, { artistId: u.ids.card })
    const fb = (await admin.from("feedback").select("signal, deleted_at").eq("user_id", u.id)).data ?? []
    expect(Object.keys(await rowsOf(u))).toContain("waiting")
    rec("action: undo a like", { undo, row: (await rowsOf(u)).card, feedback: fb.map((f) => `${f.signal}${f.deleted_at ? " (undone)" : ""}`) })
  })

  it("Unsave leaves the queue row alone", async () => {
    const u = await newUser()
    await seedRows(u, [{ key: "card" }, { key: "waiting" }])
    await actions.save(u.ids.card)
    const un = await call(unsave, "DELETE", "/api/saves", { artistId: u.ids.card })
    expect(Object.keys(await rowsOf(u))).toContain("waiting")
    rec("action: unsave", { un, row: (await rowsOf(u)).card })
  })

  it("an artist with no roster row is a 404 for Like and Save", async () => {
    await newUser()
    const ghost = "00000000-0000-4000-8000-000000000001"
    rec("action: unknown artist", { like: await actions.like(ghost), save: await actions.save(ghost) })
  })
})

describe("a genre change", () => {
  const actions = {
    dismiss: (id: string) => call(feedback, "POST", "/api/feedback", { artistId: id, signal: "skip" }),
    like: (id: string) => call(feedback, "POST", "/api/feedback", { artistId: id, signal: "thumbs_up" }),
    save: (id: string) => call(save, "POST", "/api/saves", { artistId: id }),
  }
  async function seedQueue() {
    const u = await newUser({ selected_genres: ["rock"] })
    await seedRows(u, [
      { key: "waiting1", score: 0.9 },
      { key: "waiting2", score: 0.8 },
      { key: "expired", expires: -1, score: 0.7 },
      { key: "met", seen: -1 },
      { key: "dismissed", seen: -2, skip: -2 }, // a different day from `met`: History sorts by seen_at
    ])
    await setList(u, ["waiting1", "waiting2", "expired"])
    return u
  }
  const patch = (body: unknown) => call(settings, "PATCH", "/api/settings", body)

  it("keeps the waiting cards, their order and the saved list (#294)", async () => {
    const u = await seedQueue()
    const before = { rows: await rowsOf(u), list: await listOf(u), cards: await feedKeys(u) }
    expect(before.cards).toEqual(["waiting1", "waiting2", "expired"])
    const answer = await patch({ selectedGenres: ["jazz"] })
    expect({ rows: await rowsOf(u), list: await listOf(u) }).toEqual({ rows: before.rows, list: before.list })
    rec("genres: change", { answer, rows: await rowsOf(u), list: await listOf(u) })
    expect(await feedKeys(u)).toEqual(before.cards)
  })

  it("D1: a rating on a waiting card afterwards counts: Dismiss sticks, Like reaches History, Save marks it seen", async () => {
    const u = await seedQueue()
    await patch({ selectedGenres: ["jazz"] })
    const dismiss = await actions.dismiss(u.ids.waiting1)
    const like = await actions.like(u.ids.waiting2)
    const saved = await actions.save(u.ids.expired)
    const history = await getHistoryPage(countingClient(), u.id, { offset: 0, limit: 10 })
    const fb = (await admin.from("feedback").select("signal").eq("user_id", u.id)).data ?? []
    expect(await feedKeys(u)).toEqual([])
    rec("genres: D1 open cards", {
      answers: named(u, { dismiss, like, saved }),
      rows: await rowsOf(u),
      feedback: fb.map((f) => f.signal),
      saves: (await admin.from("saves").select("id").eq("user_id", u.id)).data?.length,
      history: history.history.map((h) => `${h.artist_data.name.slice(u.tag.length + 1)}:${h.signal}`),
    })
  })

  const same: [string, Record<string, unknown>, Record<string, unknown>][] = [
    ["the same genres", { selectedGenres: ["rock"] }, { selected_genres: ["rock"] }],
    ["the same genres with a retired tag dropped (#243, D4)", { selectedGenres: ["rock"] }, { selected_genres: ["rock", "no-such-genre-tag-xyz"] }],
    ["a fame change only", { fameLevel: 3 }, { selected_genres: ["rock"] }],
  ]
  it.each(same)("%s leave the queue alone", async (name, body, fields) => {
    const u = await seedQueue()
    await admin.from("users").update(fields).eq("id", u.id)
    const answer = await patch(body)
    rec(`genres: no wipe for ${name}`, { answer, rows: await rowsOf(u), list: await listOf(u) })
  })

  it("D4 (F4): two saves in a row, the later one wins and the queue stays", async () => {
    // A slow clean-up save from a Settings page loaded before F4 lands after a real edit: the server cannot tell them apart.
    const u = await seedQueue()
    const edit = await patch({ selectedGenres: ["jazz"] })
    await seedRows(u, [{ key: "fresh" }])
    const stale = await patch({ selectedGenres: ["rock"] })
    const { data } = await admin.from("users").select("selected_genres").eq("id", u.id).single()
    rec("genres: D4 stale save", { edit, stale, genres: data!.selected_genres, rows: await rowsOf(u) })
  })
})
