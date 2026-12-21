/**
 * The edges of the Feed queue, on the real schema (#288): a second user who must be left alone (the "bystander"
 * every scenario gets from check-kit's seedRows), requests that fail, a rating that lands while its card is being
 * rewritten, overlapping builds, a rejecting `finish()`, the colour pass, boundary times, and the two cron jobs
 * that read the queue (mb-backfill, weekly-playlist). Legend (F1 to F5, D1 to D11) in feed-queue.check.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { admin, call, cleanup, countingClient, kit, listOf, named, newUser, offer, quietBystander, recorded, resnapBystander, rowsOf, seedRows, type Spec, type U } from "./check-kit"
import { GET as readFeed } from "@/app/api/recommendations/route"
import { POST as generate } from "@/app/api/recommendations/generate/route"
import { POST as save } from "@/app/api/saves/route"
import { POST as feedback } from "@/app/api/feedback/route"
import { DELETE as returnToFeed } from "@/app/api/dismiss/[artistId]/route"
import { PATCH as settings } from "@/app/api/settings/route"
import { GET as mbBackfill } from "@/app/api/cron/mb-backfill/route"
import { GET as weeklyPlaylist } from "@/app/api/cron/weekly-playlist/route"
import { getHistoryPage } from "@/lib/history/query"
import { loadStats } from "@/app/(app)/stats/stats-data"
import { FeedQueue } from "@/lib/feed-queue"
import { runColorPass } from "@/lib/recommendation/refresh-feed"
import { createServiceClient } from "@/lib/supabase/server"

const rec = (name: string, actual: unknown) => recorded("feed-queue-edges", name, actual)
beforeEach(() => void vi.spyOn(Math, "random").mockReturnValue(0.5))
afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

const DAYM = 1440
const IMG = "https://img.example.com/x.jpg"
const post = (q = "") => call(generate, "POST", `/api/recommendations/generate${q}`)
const state = async (u: U) => ({ rows: await rowsOf(u), list: await listOf(u) })
const setList = (u: U, keys: string[] | null) => admin.from("users").update({ feed_artist_ids: keys && keys.map((k) => u.ids[k]) }).eq("id", u.id)
const cooldownOff = (u: U) => admin.from("users").update({ last_generated_at: null }).eq("id", u.id)
const rate = (key: string, u: U, signal = "thumbs_up") => call(feedback, "POST", "/api/feedback", { artistId: u.ids[key], signal })

/** Six waiting rows n0..n5 (a list of the first three), one dismissed row `d`, and a Last.fm that offers six other artists m0..m5. */
async function fresh(opts: { list?: boolean; offered?: number; prefix?: string; fields?: Record<string, unknown>; old?: Spec[] } = {}): Promise<U> {
  const u = await newUser(opts.fields)
  await seedRows(u, opts.old ?? [
    ...Array.from({ length: 6 }, (_, i): Spec => ({ key: `n${i}`, created: -1, score: 0.9 - i / 10, image: IMG, source: i % 2 ? "genre" : "similar", from: i % 2 ? "b" : "a", pop: 20 + i })),
    { key: "d", created: -2, seen: -1, skip: -1, score: 0.5 },
  ])
  if (opts.list !== false) await setList(u, ["n0", "n1", "n2"])
  await admin.from("seed_artists").insert({ user_id: u.id, name: `${u.tag}-seed` })
  offer(u, opts.prefix ?? "m", opts.offered ?? 6) // "m": new artists; "n": the six already waiting
  return u
}

/** Regenerate or append, then after(): the answer, the queue after each half, and the requests. */
async function build(u: U, q = "?replace=true") {
  kit.clearCounts()
  const answer = await post(q)
  const response = { ...(await state(u)), requests: kit.counts("recommendation_cache", "users") }
  kit.clearCounts()
  await kit.runBackground()
  return { answer, response, settled: { ...(await state(u)), requests: kit.counts("recommendation_cache", "users") } }
}

// ── S2: a rating lands while a build rewrites that same card ─────────────────

describe("a rating that lands while a build rewrites the same card", () => {
  it("the rewrite loses: seen_at is kept and the Like stays in History", async () => {
    const u = await fresh({ prefix: "n" })
    let rated: unknown
    kit.before({ table: "recommendation_cache", method: "PATCH", has: u.ids.n2 }, async () => void (rated = await rate("n2", u)))
    const r = await build(u, "")
    const history = await getHistoryPage(countingClient(), u.id, { offset: 0, limit: 10 })
    expect((await rowsOf(u)).n2).toContain("s:now")
    rec("race: rating during a rewrite", { rated: named(u, rated), answer: r.answer, requests: r.response.requests, rows: r.settled.rows, history: history.history.map((h) => `${h.artist_data.name.slice(u.tag.length + 1)}:${h.signal}`) })
  })
})

// ── S3: failing requests ─────────────────────────────────────────────────────

describe("a failing request", () => {
  const readOf = () => call(readFeed, "GET", "/api/recommendations")
  const settle = async (q: string) => { const a = await post(q); await kit.runBackground(); return a }
  const returnD = (u: U) => call(returnToFeed, "DELETE", `/api/dismiss/${u.ids.d}`, undefined, { artistId: u.ids.d })
  const cases: [string, { table: string; method?: string; has?: string }, (u: U) => Promise<unknown>, { list?: boolean; offered?: number; prefix?: string; fields?: Record<string, unknown> }?][] = [
    ["the listed read", { table: "recommendation_cache", method: "GET", has: "artist_id=in." }, readOf],
    ["the queue read", { table: "recommendation_cache", method: "GET", has: "order=score" }, readOf],
    ["the History read", { table: "recommendation_cache", method: "GET", has: "seen_at=not.is.null" }, async (u) => getHistoryPage(countingClient(), u.id, { offset: 0, limit: 10 }).catch((e) => ({ threw: String(e.message ?? e) }))],
    ["the list save", { table: "users", method: "PATCH" }, readOf, { list: false }],
    ["the drop", { table: "recommendation_cache", method: "PATCH", has: "expires_at=gt." }, () => settle("?replace=true")],
    ["the list reset", { table: "users", method: "PATCH" }, () => settle("?replace=true")],
    ["the restore", { table: "recommendation_cache", method: "PATCH", has: "expires_at=eq." }, () => settle("?replace=true"), { offered: 3 }],
    ["Save's seen_at stamp", { table: "recommendation_cache", method: "PATCH" }, (u) => call(save, "POST", "/api/saves", { artistId: u.ids.n3 })],
    ["rpc_clear_dismiss_v2", { table: "rpc/rpc_clear_dismiss_v2" }, returnD],
    ["the writer's read", { table: "recommendation_cache", method: "GET", has: "select=artist_id,seen_at,skip_at" }, () => settle("")],
    ["the writer's rewrite", { table: "recommendation_cache", method: "PATCH", has: "skip_at=is.null" }, () => settle(""), { prefix: "n" }],
    ["the genre wipe", { table: "recommendation_cache", method: "DELETE" }, () => call(settings, "PATCH", "/api/settings", { selectedGenres: ["jazz"] }), { fields: { selected_genres: ["rock"] } }],
    ["Return to Feed's stamp", { table: "recommendation_cache", method: "PATCH" }, returnD],
    ["the cap count", { table: "recommendation_cache", method: "HEAD" }, () => settle("")],
    ["the full-build count", { table: "recommendation_cache", method: "HEAD" }, () => settle("?replace=true"), { offered: 3 }],
    ["the colour read", { table: "recommendation_cache", method: "GET", has: "select=artist_id,artist_data" }, async (u) => void (await runColorPass(createServiceClient(), u.id))],
    ["the colour write", { table: "recommendation_cache", method: "PATCH" }, async (u) => void (await runColorPass(createServiceClient(), u.id))],
  ]
  it.each(cases)("%s", async (name, match, action, opts) => {
    const u = await fresh(opts)
    kit.failing(match)
    kit.clearCounts()
    const answer = await action(u)
    rec(`failing: ${name}`, { answer: answer === undefined ? null : named(u, answer), ...(await state(u)), requests: kit.counts("recommendation_cache", "users", "rpc/rpc_clear_dismiss_v2") })
  })
})

// ── S4: what a row keeps, and the order of a read ────────────────────────────

describe("rows and reads", () => {
  it("a Feed read orders by score, not by insert order, and takes the sources in turn (a1 b1 a2 b2, not a1 a2 b1 b2)", async () => {
    const u = await newUser()
    await seedRows(u, [
      { key: "a2", score: 0.8, from: "A" }, { key: "b2", score: 0.6, from: "B" }, { key: "a1", score: 0.9, from: "A" }, { key: "b1", score: 0.7, from: "B" },
    ])
    const res = await call(readFeed, "GET", "/api/recommendations")
    rec("read: score order and interleave", { cards: named(u, (res.body as { recommendations: { id: string }[] }).recommendations.map((c) => c.id)), list: await listOf(u) })
  })
})

// ── M1, M2: overlapping builds, a rejecting finish() ─────────────────────────

describe("builds that overlap or fail late", () => {
  it("M1: A is thin (3 cards) and B follows: what B replaced does not come back, in either order of the after() halves", async () => {
    const out: Record<string, unknown> = {}
    for (const order of ["A first", "B first"]) {
      const u = await fresh({ offered: 3, prefix: "a" })
      await post("?replace=true")
      const [bgA] = kit.takeBackground()
      const afterA = await state(u)
      offer(u, "m", 3)
      await cooldownOff(u)
      await post("?replace=true")
      const [bgB] = kit.takeBackground()
      const afterB = await state(u)
      if (order === "A first") { await bgA(); await bgB() } else { await bgB(); await bgA() }
      out[order] = { afterA, afterB, final: await state(u) }
      await cleanup()
    }
    rec("race: thin A then B", out)
  })

  it("M2: a finish() that rejects is logged, and the restore and the colours still follow", async () => {
    const u = await fresh({ offered: 3 })
    kit.finishFails = true
    rec("failing: finish rejects", await build(u))
  })
})

// ── M3: the colour pass ──────────────────────────────────────────────────────

describe("the colour pass", () => {
  const colours = async (u: U) => {
    const { data } = await admin.from("artists").select("id, artist_color").in("id", Object.values(u.ids))
    const by = new Map((data ?? []).map((a) => [a.id as string, a.artist_color as string | null]))
    return Object.fromEntries(Object.entries(u.ids).map(([k, id]) => [k, by.get(id) ?? null]))
  }
  it("colours live unseen rows that lack one or hold the default; leaves met, expired, no-image and coloured ones", async () => {
    const u = await newUser()
    await seedRows(u, [{ key: "live", image: IMG }, { key: "met", seen: -1, image: IMG }, { key: "expired", expires: -1, image: IMG }, { key: "coloured", image: IMG }, { key: "default", image: IMG }, { key: "noImage" }])
    await admin.from("artists").update({ artist_color: "#112233" }).eq("id", u.ids.coloured)
    await admin.from("artists").update({ artist_color: "#8b5cf6" }).eq("id", u.ids.default)
    kit.clearCounts()
    await runColorPass(createServiceClient(), u.id)
    rec("colours: which rows", { colours: await colours(u), rows: await rowsOf(u), requests: kit.counts("recommendation_cache", "artists") })
  })

  it("reads the 150 newest live rows", async () => {
    const u = await newUser()
    await seedRows(u, Array.from({ length: 160 }, (_, i): Spec => ({ key: `r${String(i).padStart(3, "0")}`, created: -i, minutes: true, expires: 30 * DAYM, image: IMG })))
    kit.clearCounts()
    await runColorPass(createServiceClient(), u.id)
    const c = await colours(u)
    const without = Object.keys(c).filter((k) => !c[k])
    rec("colours: limit 150", { coloured: Object.keys(c).length - without.length, without, requests: kit.counts("recommendation_cache", "artists") })
  })
})

// ── M4: boundaries ───────────────────────────────────────────────────────────

describe("boundaries", () => {
  it("a build of exactly 5 is full (the old queue stays dropped); 4 is thin (it comes back)", async () => {
    const out: Record<string, unknown> = {}
    for (const n of [4, 5]) {
      const u = await fresh({ offered: n, old: [{ key: "o1", created: -1 }, { key: "o2", created: -1 }] })
      await admin.from("users").update({ feed_artist_ids: [u.ids.o1] }).eq("id", u.id)
      const r = await build(u)
      out[`${n} cards`] = r.settled
      await cleanup()
    }
    rec("boundary: build of 4 and 5", out)
  })

  it("a met row resurfaces 7 days on: 5 minutes before is still cooling, 5 minutes after is back", async () => {
    const u = await fresh({ prefix: "n",
      old: [
        { key: "n0", created: -9 * DAYM, seen: -(7 * DAYM + 5), minutes: true, expires: 30 * DAYM },
        { key: "n1", created: -9 * DAYM, seen: -(7 * DAYM - 5), minutes: true, expires: 30 * DAYM },
      ],
      list: false,
    })
    rec("boundary: 7-day cooldown", await build(u, ""))
  })

  it("rows created a minute before the build are old (dropped, and not counted as its cards)", async () => {
    const u = await fresh({ offered: 3, old: [1, 2, 3].map((i): Spec => ({ key: `o${i}`, created: -1, minutes: true, expires: 30 * DAYM })) })
    await setList(u, ["o1", "o2"])
    rec("boundary: created a minute before", await build(u))
  })

  it("Underground: a loud artist that was rated and is on the list stays in the cards and out of the unrated Feed", async () => {
    const u = await newUser({ fame_level: 0 })
    await seedRows(u, [{ key: "quiet1", pop: 30, score: 0.9 }, { key: "loud1", pop: 70, score: 0.8 }, { key: "quiet2", pop: 50, score: 0.7 }, { key: "loud2", pop: 51, score: 0.6 }])
    await setList(u, ["quiet1", "loud1", "quiet2", "loud2"])
    await rate("loud1", u)
    const feed = await new FeedQueue(countingClient(), u.id).load({ keep: true })
    const read = await call(readFeed, "GET", "/api/recommendations")
    rec("boundary: underground rated and listed", { cards: named(u, feed.cards.map((c) => c.id)), unrated: named(u, feed.unrated.map((c) => c.id)), read: named(u, (read.body as { recommendations: { id: string }[] }).recommendations.map((c) => c.id)), list: await listOf(u) })
  })

  it("History is ordered by when the card was rated, not when the row was made", async () => {
    const u = await newUser()
    await seedRows(u, [{ key: "a", created: -1, seen: -3 }, { key: "b", created: -2, seen: -1 }, { key: "c", created: -3, seen: -2 }])
    const page = await getHistoryPage(countingClient(), u.id, { offset: 0, limit: 10 })
    rec("boundary: history order", page.history.map((h) => h.artist_data.name.slice(u.tag.length + 1)))
  })
})

// ── S1: the bystander, where the plain seeding is not enough ─────────────────

describe("another user's rows are not this user's", () => {
  it("the writer's cooldown read and the exclusions look at this user only", async () => {
    const u = await fresh({ list: false, old: [{ key: "n2", created: -2, seen: -1, skip: -1 }, { key: "n3", created: -9, seen: -8 }] })
    // the bystander rated n0 yesterday (in the 7-day cooldown) and dismissed n1; the user has done neither
    await seedRows(u, [{ key: "n0", seen: -1 }, { key: "n1", seen: -1, skip: -1 }], { only: "by" })
    offer(u, "n", 6)
    const r = await build(u, "")
    rec("bystander: cooldown and exclusions", { answer: r.answer, rows: r.settled.rows })
  })

  it("History and Stats count this user's verdicts, not another's on the same artist", async () => {
    const u = await newUser()
    await seedRows(u, [{ key: "x", seen: -1 }, { key: "y", seen: -2 }])
    await admin.from("feedback").insert({ user_id: u.by, artist_id: u.ids.x, signal: "thumbs_up" })
    await admin.from("saves").insert({ user_id: u.by, artist_id: u.ids.y, artist_name: "y" })
    await resnapBystander(u)
    const history = await getHistoryPage(countingClient(), u.id, { offset: 0, limit: 10 })
    const stats = await loadStats(countingClient(), u.id)
    rec("bystander: history and stats", { history: history.history.map((h) => `${h.artist_data.name.slice(u.tag.length + 1)}:${h.signal}${h.bookmarked ? " (saved)" : ""}`), totalDiscovered: stats.totalDiscovered })
  })

  it("the restore only touches this user's rows, even one with the same drop stamp", async () => {
    const u = await fresh({ offered: 3, old: [{ key: "o1", created: -1 }, { key: "o2", created: -1 }] })
    await post("?replace=true")
    const { data } = await admin.from("recommendation_cache").select("expires_at").eq("user_id", u.id).eq("artist_id", u.ids.o1).single()
    await admin.from("recommendation_cache").update({ expires_at: data!.expires_at }).eq("user_id", u.by).like("source", "bystander").eq("score", 5)
    await resnapBystander(u)
    await kit.runBackground()
    rec("bystander: restore", await state(u))
  })
})

// ── M5: the saved name, the null-list guard, and the two cron jobs ───────────

describe("smaller guards", () => {
  it("a save keeps the artist's name from the roster, never the queue row's copy", async () => {
    const u = await newUser()
    await seedRows(u, [{ key: "inQueue" }])
    const roster = (await admin.from("artists").insert({ name: `${u.tag}-roster`, name_lower: `${u.tag}-roster` }).select("id").single()).data!.id as string
    u.ids.roster = roster
    await admin.from("recommendation_cache").delete().eq("user_id", u.id).eq("artist_id", u.ids.inQueue)
    await seedRows(u, [{ key: "second" }])
    await admin.from("artists").update({ name: `${u.tag}-roster-name` }).eq("id", roster)
    // the roster's name for the two with a queue row differs from the queue row's, so it shows if the queue row's were used
    await admin.from("artists").update({ name: `${u.tag}-roster-of-second` }).eq("id", u.ids.second)
    await admin.from("artists").update({ name: `${u.tag}-roster-of-inQueue` }).eq("id", u.ids.inQueue)
    const answers = [await call(save, "POST", "/api/saves", { artistId: u.ids.second }), await call(save, "POST", "/api/saves", { artistId: roster }), await call(save, "POST", "/api/saves", { artistId: u.ids.inQueue })]
    const saves = (await admin.from("saves").select("artist_id, artist_name").eq("user_id", u.id)).data ?? []
    rec("save: artist name", { answers: named(u, answers), names: named(u, Object.fromEntries(saves.map((s) => [Object.entries(u.ids).find(([, id]) => id === s.artist_id)?.[0], s.artist_name]))) })
  })

  it("a first list is not saved over one another tab saved meanwhile", async () => {
    const u = await newUser()
    await seedRows(u, Array.from({ length: 3 }, (_, i): Spec => ({ key: `r${i}`, score: 0.9 - i / 10 })))
    kit.before({ table: "users", method: "PATCH" }, async () => void (await setList(u, ["r2"])))
    kit.clearCounts()
    const read = await call(readFeed, "GET", "/api/recommendations")
    rec("list: null-list guard", { cards: named(u, (read.body as { recommendations: { id: string }[] }).recommendations.map((c) => c.id)), list: await listOf(u), requests: kit.counts("users") })
  })

  const weekly = async (u: U) => {
    kit.assembled.length = 0
    const answer = await call(weeklyPlaylist, "GET", "/api/cron/weekly-playlist")
    return { answer, assembled: [...kit.assembled], rows: Object.keys(await rowsOf(u)).length }
  }
  it("the weekly playlist leaves a good playlist alone when the Feed is nearly empty, and makes a first one from what there is", async () => {
    const out: Record<string, unknown> = {}
    for (const [name, rows, hasPlaylist] of [["thin Feed, has a playlist", 3, true], ["enough cards, has a playlist", 6, true], ["thin Feed, no playlist yet", 3, false]] as const) {
      const u = await newUser({ weekly_playlist_opt_in: true, ...(hasPlaylist ? { flipside_playlist_id: "pl" } : {}) })
      await seedRows(u, Array.from({ length: rows }, (_, i): Spec => ({ key: `r${i}`, score: 0.9 - i / 10 })))
      out[name] = await weekly(u)
      await cleanup()
    }
    rec("playlist: thin Feed guard", out)
  })

  describe("mb-backfill", () => {
    const run = async (u: U) => {
      kit.mbLookups.length = 0
      const answer = await call(mbBackfill, "GET", "/api/cron/mb-backfill")
      return { answer: answer.body, first: named(u, kit.mbLookups.slice(0, 5)) }
    }
    const artists = (u: U, rows: { key: string; attempted?: number | null }[]) =>
      admin.from("artists").insert(rows.map((r) => ({ id: (u.ids[r.key] = crypto.randomUUID()), name: `${u.tag}-${r.key}`, name_lower: `${u.tag}-${r.key}`, genres: ["indie"], popularity: 30, mbid_attempted_at: r.attempted == null ? null : new Date(Date.now() + r.attempted * 60_000).toISOString() }))).then(({ error }) => { if (error) throw new Error(error.message) })

    it("goes to the artists a person can see first, then liked and saved ones, and skips one tried within 14 days", async () => {
      const u = await newUser()
      await quietBystander(u)
      const dueOld = -15 * DAYM
      await artists(u, [
        // plain ones come after, in no fixed order: only the first five lookups are recorded
        { key: "plain1" }, { key: "plain2" },
        { key: "listed", attempted: dueOld }, { key: "unseen" }, // never tried: first of its tier
        { key: "saved", attempted: dueOld }, { key: "liked" },
        { key: "recent", attempted: -DAYM }, // tried yesterday: not due, even though it is listed
      ])
      await setList(u, ["listed", "recent"])
      await seedRows(u, [{ key: "u1", score: 0.4 }]) // an unseen row of its own
      await admin.from("artists").update({ mbid_attempted_at: new Date(Date.now() - 16 * 86_400_000).toISOString() }).eq("id", u.ids.u1)
      await admin.from("recommendation_cache").insert({ user_id: u.id, artist_id: u.ids.unseen, artist_data: { name: "unseen" }, score: 0.1, why: {}, source: "check", expires_at: new Date(Date.now() + 86_400_000).toISOString() })
      expect((await admin.from("saves").insert({ user_id: u.id, artist_id: u.ids.saved, artist_name: "s" })).error).toBeNull()
      expect((await admin.from("feedback").insert({ user_id: u.id, artist_id: u.ids.liked, signal: "thumbs_up" })).error).toBeNull()
      await resnapBystander(u)
      rec("mb-backfill: priority", await run(u))
    })

    it("pages its in() reads in chunks of 200 and puts the oldest attempts first across chunks", async () => {
      const u = await newUser()
      await quietBystander(u)
      const keys = Array.from({ length: 250 }, (_, i) => `v${String(i).padStart(3, "0")}`)
      // v249 was tried longest ago; it is in the second chunk of the list
      await artists(u, keys.map((key, i) => ({ key, attempted: -15 * DAYM - i })))
      await setList(u, keys)
      await resnapBystander(u)
      const r = await run(u)
      rec("mb-backfill: paging", r)
    })
  })
})

// ── Review round 2: the writer, the clock, the awaited reset, the reads' limits ──

describe("the writer and the build around it", () => {
  const history = async (u: U) => (await getHistoryPage(countingClient(), u.id, { offset: 0, limit: 10 })).history.map((h) => `${h.artist_data.name.slice(u.tag.length + 1)}:${h.signal}`)

  it("a rating given before the writer reads the row: the row is in cooldown and the build leaves it alone", async () => {
    const u = await fresh({ prefix: "n" })
    kit.before({ table: "recommendation_cache", method: "GET", has: "select=artist_id,seen_at,skip_at" }, async () => void (await rate("n2", u)))
    const r = await build(u)
    expect((await rowsOf(u)).n2).toContain("s:now")
    rec("race: rating before the writer's read", { answer: r.answer, rows: r.settled.rows, history: await history(u) })
  })

  it("no state is kept between builds: a second Regenerate with the same 8 artists writes all of them again", async () => {
    const u = await fresh({ offered: 8, old: [{ key: "o1", created: -1 }] })
    await build(u)
    // make the first run's rows look old, so a second write shows
    await admin.from("recommendation_cache").update({ created_at: new Date(Date.now() - 5 * 86_400_000).toISOString(), expires_at: new Date(Date.now() + 3 * 86_400_000).toISOString() }).eq("user_id", u.id).like("source", "multi%")
    await cooldownOff(u)
    const second = await build(u)
    const rows = Object.entries(second.settled.rows).filter(([k]) => k.startsWith("m"))
    expect(rows.length).toBe(8)
    for (const [, v] of rows) expect(v).toContain("c:now e:+30d")
    rec("build: twice with the same artists", second.settled)
  })

  it("one clock per build: every card of a 12-card build has the same created_at, and nothing is written twice", async () => {
    const u = await fresh({ offered: 12 })
    for (const [i, k] of ["n0", "n1"].entries()) { // two already waiting: re-queued, so the clock covers rewrites too
      kit.lastfm.similars.get(`${u.tag}-seed`)!.push({ name: `${u.tag}-${k}`, match: 0.5 - i / 100 })
      kit.lastfm.enrichment.set(`${u.tag}-${k}`, { genres: ["indie"], popularity: 60 + i })
    }
    const r = await build(u, "")
    const { data } = await admin.from("recommendation_cache").select("created_at").eq("user_id", u.id).gte("created_at", new Date(u.t0).toISOString())
    rec("build: one clock", { cards: data!.length, distinctCreatedAt: new Set(data!.map((x) => x.created_at)).size, answer: r.answer, requests: { response: r.response.requests, settled: r.settled.requests } })
  })

  it("the list reset is awaited before the response returns", async () => {
    const u = await fresh()
    let release!: () => void
    const gate = new Promise<void>((res) => (release = res))
    let reached!: () => void
    const atReset = new Promise<void>((res) => (reached = res))
    kit.before({ table: "recommendation_cache", method: "PATCH" }, async () =>
      void kit.before({ table: "users", method: "PATCH" }, async () => { reached(); await gate }))
    let responded = false
    const p = post("?replace=true").then((a) => ((responded = true), a))
    await atReset
    for (let i = 0; i < 6; i++) await admin.from("users").select("id").limit(1) // real round trips, no clock
    const respondedWhileHeld = responded
    release()
    const answer = await p
    await kit.runBackground()
    expect(respondedWhileHeld).toBe(false)
    rec("build: reset awaited", { respondedWhileHeld, answer, list: await listOf(u) })
  })

  it("a rewrite that misses (the card was rated meanwhile) is not counted as a re-queue, so nothing is replaced", async () => {
    const u = await fresh()
    kit.lastfm.similars.set(`${u.tag}-seed`, [{ name: `${u.tag}-n2`, match: 1 }])
    kit.lastfm.enrichment.set(`${u.tag}-n2`, { genres: ["indie"], popularity: 22 })
    kit.before({ table: "recommendation_cache", method: "PATCH", has: u.ids.n2 }, async () => void (await rate("n2", u)))
    const r = await build(u)
    rec("build: missed rewrite is not a re-queue", { answer: r.answer, rows: r.settled.rows, list: r.settled.list })
  })

  it("a card dismissed between the exclusions' read and the writer's read is left dismissed, not written over", async () => {
    const u = await fresh({ prefix: "n" })
    kit.before({ table: "recommendation_cache", method: "GET", has: "select=artist_id,seen_at,skip_at" }, async () => void (await call(feedback, "POST", "/api/feedback", { artistId: u.ids.n3, signal: "skip" })))
    const r = await build(u, "")
    rec("build: dismissed during the build", { answer: r.answer, n3: (await rowsOf(u)).n3, history: await history(u) })
  })
})

describe("the Feed read's limits", () => {
  const setup = async (loud: number, quiet: number) => {
    const u = await newUser({ fame_level: 0 })
    await seedRows(u, [
      ...Array.from({ length: loud }, (_, i): Spec => ({ key: `loud${String(i).padStart(2, "0")}`, pop: 70, score: 0.99 - i / 1000 })),
      ...Array.from({ length: quiet }, (_, i): Spec => ({ key: `quiet${i}`, pop: 30, score: 0.5 - i / 1000 })),
    ])
    return u
  }
  const cardsOf = async (u: U) => named(u, ((await call(readFeed, "GET", "/api/recommendations")).body as { recommendations: { id: string }[] }).recommendations.map((c) => c.id))
  it("Underground with loud artists above quiet ones: the read looks at the top 60 rows only", async () => {
    const out: Record<string, unknown> = {}
    for (const [loud, quiet] of [[25, 5], [59, 5], [60, 5]]) {
      const u = await setup(loud, quiet)
      out[`${loud} loud, ${quiet} quiet`] = await cardsOf(u)
      await cleanup()
    }
    rec("read: queue limit with Underground", out)
  })

  it("a list that keeps being changed by someone else is tried 3 times, then used as built", async () => {
    const u = await newUser()
    await seedRows(u, Array.from({ length: 3 }, (_, i): Spec => ({ key: `r${i}`, score: 0.9 - i / 10 })))
    const lists = [["r2"], ["r1"], ["r0"], ["r2"]]
    let n = 0
    kit.beforeEvery({ table: "users", method: "PATCH" }, async () => void (await setList(u, lists[n++])))
    kit.clearCounts()
    const cards = await cardsOf(u)
    rec("list: MAX_TRIES", { cards, patches: kit.counts("users"), list: await listOf(u) })
  })
})

describe("smaller reads", () => {
  it("the colour pass does not rewrite a row that already holds its colour", async () => {
    const u = await newUser()
    await seedRows(u, [{ key: "has", image: IMG }, { key: "lacks", image: IMG }])
    await admin.from("recommendation_cache").update({ artist_data: { id: u.ids.has, name: `${u.tag}-has`, genres: ["indie"], imageUrl: IMG, popularity: 30, artist_color: "#336699" } }).eq("user_id", u.id).eq("artist_id", u.ids.has)
    kit.clearCounts()
    await runColorPass(createServiceClient(), u.id)
    rec("colours: rows already coloured are not rewritten", { rows: await rowsOf(u), requests: kit.counts("recommendation_cache") })
  })

  it("mb-backfill: only live unseen, undismissed rows put an artist in the first tier; a failed read costs only their place", async () => {
    const out: Record<string, unknown> = {}
    for (const failing of [false, true]) {
      const u = await newUser()
      await quietBystander(u)
      const day = (n: number) => -n * DAYM
      const mk = (key: string, d: number) => ({ key, attempted: day(d) })
      await admin.from("artists").insert(["live", "expired", "dismissed", "met"].map((key, i) => ({ id: (u.ids[key] = crypto.randomUUID()), name: `${u.tag}-${key}`, name_lower: `${u.tag}-${key}`, genres: ["indie"], popularity: 30, mbid_attempted_at: new Date(Date.now() + mk(key, [15, 19, 18, 17][i]).attempted * 60_000).toISOString() })))
      const base = { user_id: u.id, score: 0.5, why: {}, source: "check" }
      const ad = (key: string) => ({ name: `${u.tag}-${key}` })
      const future = new Date(Date.now() + 86_400_000).toISOString()
      await admin.from("recommendation_cache").insert([
        { ...base, artist_id: u.ids.live, artist_data: ad("live"), expires_at: future },
        { ...base, artist_id: u.ids.expired, artist_data: ad("expired"), expires_at: new Date(Date.now() - 86_400_000).toISOString() },
        { ...base, artist_id: u.ids.dismissed, artist_data: ad("dismissed"), expires_at: future, skip_at: new Date().toISOString() },
        { ...base, artist_id: u.ids.met, artist_data: ad("met"), expires_at: future, seen_at: new Date().toISOString() },
      ])
      await resnapBystander(u)
      if (failing) kit.failing({ table: "recommendation_cache", method: "GET", has: "expires_at=gt." })
      kit.mbLookups.length = 0
      await call(mbBackfill, "GET", "/api/cron/mb-backfill")
      out[failing ? "unseen read fails" : "reads fine"] = named(u, kit.mbLookups.slice(0, 4))
      await cleanup()
    }
    rec("mb-backfill: the unseen read", out)
  })
})
