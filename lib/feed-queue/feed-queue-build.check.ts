/**
 * What builds do to the Feed queue TODAY, on the real schema (#288): Regenerate (full, thin, empty, failed), the
 * Feed's top-up, the weekly job, resurfacing, and the races between them. See feed-queue.check.ts for the legend
 * (F1 to F5, D1 to D11). The design is in the #255 phase 1 report, section 2 (rules), 4 and 6 (races).
 *
 * A build has two halves: the request (tier 1, then the response) and `after()` (finish, the restore, colours).
 * Records hold the queue after each half. Rows are keyed by name; `n0..` are the candidates Last.fm offers.
 *
 * Not covered here: a `finish()` that rejects (feed-queue-edges.check.ts, M2) and a real Last.fm (a Regenerate is only ever run against the fake one; see the design, section 5).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { admin, call, cleanup, kit, label, listOf, named, newUser, offer, recorded, rowsOf, seedRows, type Spec, type U } from "./check-kit"
import { POST as generate } from "@/app/api/recommendations/generate/route"
import { GET as weeklyFeed } from "@/app/api/cron/weekly-feed/route"
import { POST as feedback } from "@/app/api/feedback/route"
import { DELETE as returnToFeed } from "@/app/api/dismiss/[artistId]/route"
import { PATCH as settings } from "@/app/api/settings/route"
import { GET as readFeed } from "@/app/api/recommendations/route"
import { latestWeekday, WEDNESDAY } from "@/lib/playlist/state"
import { runColorPass } from "@/lib/recommendation/refresh-feed"
import { createServiceClient } from "@/lib/supabase/server"

const rec = (name: string, actual: unknown) => recorded("feed-queue-build", name, actual)
beforeEach(() => void vi.spyOn(Math, "random").mockReturnValue(0.5)) // fixed, so the candidate order is the same every run
afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

/** The queue as old rows (some waiting, one expired, one met, one dismissed) and a list, plus a Last.fm that offers `n` candidates. */
async function world(n: number, opts: { old?: Spec[]; list?: string[] | null; fields?: Record<string, unknown>; playable?: boolean } = {}): Promise<U> {
  const u = await newUser(opts.fields)
  await seedRows(u, opts.old ?? OLD)
  if (opts.list !== null) await admin.from("users").update({ feed_artist_ids: (opts.list ?? ["o1", "o2", "o3"]).map((k) => u.ids[k]) }).eq("id", u.id)
  await admin.from("seed_artists").insert({ user_id: u.id, name: `${u.tag}-seed` })
  offer(u, "n", n)
  if (opts.playable === false) for (let i = 0; i < n; i++) kit.itunes.set(`${u.tag}-n${i}`, [])
  return u
}
const OLD: Spec[] = [
  // each old row has its own score, source, reason and popularity, so a rewrite that loses or swaps one shows
  { key: "o1", created: -1, score: 0.9, source: "similar", from: "old-a", pop: 41 },
  { key: "o2", created: -1, score: 0.8, source: "genre", from: "old-b", pop: 42 },
  { key: "o3", created: -1, score: 0.7, source: "similar", from: "old-a", pop: 43 },
  { key: "oExpired", created: -5, expires: -1, source: "genre", pop: 44 },
  { key: "oMet", created: -2, seen: -1, source: "similar", pop: 45 },
  { key: "oDismissed", created: -2, seen: -1, skip: -1, source: "genre", pop: 46 },
]
const state = async (u: U) => ({ rows: await rowsOf(u), list: await listOf(u) })
const post = (q = "") => call(generate, "POST", `/api/recommendations/generate${q}`)
const cooldownOff = (u: U) => admin.from("users").update({ last_generated_at: null }).eq("id", u.id)
const rateOne = (key: string, u: U, signal = "thumbs_up") => call(feedback, "POST", "/api/feedback", { artistId: u.ids[key], signal })

/** Regenerate: the response, then after(). Records the queue after each half. */
async function regenerate(u: U, q = "?replace=true") {
  const answer = await post(q)
  const response = await state(u)
  await kit.runBackground()
  const settled = await state(u)
  return { answer, response, settled }
}

describe("the genres a build uses (#294)", () => {
  /** Last.fm's top artist for each genre leads to eight new artists: jazz0.. or rock0.. */
  function genreWorld(u: U) {
    kit.lastfm.tags = (tag) => (["jazz", "rock"].includes(tag) ? [`${u.tag}-${tag}Top`] : [])
    for (const g of ["jazz", "rock"]) kit.lastfm.similars.set(`${u.tag}-${g}Top`, Array.from({ length: 8 }, (_, i) => ({ name: `${u.tag}-${g}${i}`, match: 1 - i * 0.01 })))
  }
  const pick = (body: object) => call(settings, "PATCH", "/api/settings", body)
  const newOf = async (u: U, genre: string) => Object.keys(await rowsOf(u)).filter((k) => new RegExp(`^${genre}\\d`).test(k)).length

  it.each([
    ["Regenerate", () => post("?replace=true")],
    ["the automatic top-up", () => post()],
    ["the weekly Feed", () => call(weeklyFeed, "GET", "/api/cron/weekly-feed")],
  ])("%s after a genre change uses the new genres, not the old ones", async (_name, build) => {
    const u = await newUser({ selected_genres: ["rock"] })
    await seedRows(u, OLD)
    genreWorld(u)
    expect((await pick({ selectedGenres: ["jazz"] })).status).toBe(200)
    expect(await newOf(u, "jazz")).toBe(0) // the change itself builds nothing
    expect((await build()).status).toBe(200)
    await kit.runBackground()
    expect({ jazz: await newOf(u, "jazz"), rock: await newOf(u, "rock") }).toEqual({ jazz: 8, rock: 0 })
  })

  it("onboarding: genres picked with no queue yet give a first Feed of them", async () => {
    const u = await newUser({ onboarding_completed_at: null })
    genreWorld(u)
    expect((await pick({ selectedGenres: ["jazz"], preferredMusicPlatform: "spotify" })).status).toBe(200)
    expect((await pick({ onboardingCompleted: true })).status).toBe(200)
    expect((await post()).status).toBe(200)
    await kit.runBackground()
    const { body } = await call(readFeed, "GET", "/api/recommendations")
    const cards = (body as { recommendations: { name: string }[] }).recommendations.map((c) => c.name.slice(u.tag.length + 1))
    expect(cards.sort()).toEqual(Array.from({ length: 8 }, (_, i) => `jazz${i}`))
  })
})

describe("Regenerate (the Feed's replace mode)", () => {
  it("full build: new cards at once, the old queue set aside, the list reset", async () => {
    const u = await world(12)
    // D2: the old queue goes after the FIRST batch (>= 1 card written), before the build is known to be full.
    rec("regenerate: full", await regenerate(u))
  })

  it("thin build (3 cards, < 5): the old queue comes back after, the list stays reset", async () => {
    const u = await world(3)
    const r = await regenerate(u)
    rec("regenerate: thin", r)
    // The restore only touches rows whose expiry is the drop stamp: the ones that were waiting, not the expired or met ones.
    expect(r.response.rows.o1).toContain("e:now")
    expect(r.settled.rows.o1).toContain("e:+30d")
  })

  it.each([
    ["3 cards so far: the old queue comes back", 3, "restored"],
    ["5 cards so far: the new Feed stands", 12, "set aside"],
  ])("F3: a background part that never ends still reaches the restore inside the 300 seconds; %s", async (_name, offered, expected) => {
    const u = await world(offered)
    const start = Date.now()
    kit.finishHangs = true
    // The person waited 200 s for the first cards; the 300 s run from the request.
    vi.useFakeTimers({ toFake: ["Date"], now: start })
    kit.before({ table: "recommendation_cache", method: "POST" }, async () => void vi.setSystemTime(start + 200_000))
    try {
      expect((await post("?replace=true")).status).toBe(200)
      const waiting = async () => {
        const { data } = await admin.from("recommendation_cache").select("expires_at").eq("user_id", u.id).eq("artist_id", u.ids.o1).single()
        return Date.parse(data!.expires_at) > start + 86_400_000 ? "restored" : "set aside"
      }
      expect(await waiting()).toBe("set aside")

      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: start + 200_000 })
      const [background] = kit.takeBackground()
      const done = background().then(() => "done")
      await vi.advanceTimersByTimeAsync(60_000)
      vi.setSystemTime(start + 260_000)
      expect(kit.counts("recommendation_cache")["recommendation_cache HEAD"]).toBeUndefined() // still leaves the build its time
      await vi.advanceTimersByTimeAsync(25_000) // the abort at 260 s, then the 10 s a build gets to stop
      vi.useRealTimers()
      expect(await Promise.race([done, new Promise((r) => setTimeout(() => r("never"), 5000))])).toBe("done")
      expect(await waiting()).toBe(expected)
    } finally {
      vi.useRealTimers()
    }
  })

  describe("#352: the background part is stopped by the 270 s deadline, with the real abort wired through", () => {
    /** Generate with Regenerate: tier 1 at 200 s; the background part starts then and gets `finishHook`. Returns the Feed's rows after it settled. */
    async function cut(u: U, hook: NonNullable<typeof kit.finishHook>, duringGrace?: () => Promise<void>) {
      const start = Date.now()
      kit.finishHook = hook
      vi.useFakeTimers({ toFake: ["Date"], now: start })
      kit.before({ table: "recommendation_cache", method: "POST" }, async () => void vi.setSystemTime(start + 200_000))
      try {
        expect((await post("?replace=true")).status).toBe(200)
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: start + 200_000 })
        const [background] = kit.takeBackground()
        const done = background().then(() => "done")
        await vi.advanceTimersByTimeAsync(60_000) // the abort at 260 s
        await duringGrace?.() // real database time, which the fake clock cannot wait for
        await vi.advanceTimersByTimeAsync(10_000) // stopped, or given up on, by 270 s
        vi.useRealTimers()
        expect(await Promise.race([done, new Promise((r) => setTimeout(() => r("never"), 5000))])).toBe("done")
        const { data } = await admin.from("recommendation_cache").select("expires_at").eq("user_id", u.id).eq("artist_id", u.ids.o1).single()
        const newRows = Object.keys(await rowsOf(u)).filter((k) => k.startsWith("n")).length
        return { oldQueue: Date.parse(data!.expires_at) > start + 86_400_000 ? "restored" : "set aside", newRows }
      } finally {
        vi.useRealTimers()
      }
    }
    const untilAborted = (signal: AbortSignal | undefined) => new Promise<void>((r) => signal?.addEventListener("abort", () => r()))

    it("a build that starts its tiers after the abort writes nothing more: tier 1's 5 cards are all there is", async () => {
      const u = await world(12) // without the signal reaching the engine, tier 2 would add 15 more
      const r = await cut(u, async (signal, real) => { await untilAborted(signal); await real() })
      expect(r).toEqual({ oldQueue: "set aside", newRows: 5 })
    })

    it("a write that lands during the grace is counted by the settle", async () => {
      const u = await world(3) // tier 1 wrote 3: thin, so the old queue would come back
      let wrote: Promise<void> = Promise.resolve()
      const r = await cut(
        u,
        async (signal) => {
          await untilAborted(signal)
          wrote = seedRows(u, [{ key: "n3x", created: 0 }, { key: "n4x", created: 0 }, { key: "n5x", created: 0 }], { mirror: false })
          await wrote
        },
        () => wrote,
      )
      expect(r).toEqual({ oldQueue: "set aside", newRows: 6 })
    })
  })

  it.each([
    ["the background part wrote a full Feed: the old queue is set aside then", 6, "set aside"],
    ["the background part wrote too few: the old queue comes back, as after a thin build", 3, "restored"],
  ] as const)("tier 1 wrote nothing, so nothing was set aside; %s", async (_name, n, expected) => {
    const u = await world(0) // nothing for tier 1: with a queue to keep, that answers as an outage (#349), and the background part still runs
    kit.finishHook = async (_signal, real) => {
      await seedRows(u, Array.from({ length: n }, (_, i) => ({ key: `late${i}`, created: 0 })), { mirror: false })
      await real()
    }
    const answer = await post("?replace=true")
    expect(answer.status).toBe(503)
    expect((await rowsOf(u)).o1).toContain("e:+30d") // not set aside yet
    await kit.runBackground()
    const rows = await rowsOf(u)
    expect({ o1: rows.o1.includes("e:+30d") ? "restored" : "set aside", late: Object.keys(rows).filter((k) => k.startsWith("late")).length, list: await listOf(u) }).toEqual({ o1: expected, late: n, list: null })
  })

  // Last.fm offers 4 artists and none has a preview; the build softens down to the cold start, whose empty answer reads as an outage
  it("empty build (nothing playable): 503, nothing is dropped, the old queue is untouched", async () => {
    const u = await world(4, { playable: false })
    rec("regenerate: empty", await regenerate(u))
  })

  it("D6: a build that only re-queues what is already waiting answers count 0 but still replaces", async () => {
    const old: Spec[] = [...OLD, ...Array.from({ length: 6 }, (_, i) => ({ key: `n${i}`, created: -1, score: 0.5 - i / 100 }))]
    const u = await world(6, { old })
    rec("regenerate: D6 requeue only", await regenerate(u))
  })

  it("a failed build changes nothing: failing reads and writes", async () => {
    const cases: [string, () => void][] = [
      ["the cooldown read fails, so nothing is written", () => kit.failing({ table: "recommendation_cache", method: "GET", has: "select=artist_id,seen_at,skip_at" })],
      ["the insert fails", () => kit.failing({ table: "recommendation_cache", method: "POST" })],
      ["a read the engine needs fails and the build throws (the cooldown stays burned)", () => kit.failing({ table: "seed_artists", method: "GET" })],
    ]
    const out: Record<string, unknown> = {}
    for (const [name, arm] of cases) {
      const u = await world(8)
      arm()
      out[name] = { ...(await regenerate(u)), lastGeneratedAt: label((await admin.from("users").select("last_generated_at").eq("id", u.id).single()).data!.last_generated_at, u.t0) }
      await cleanup()
    }
    rec("regenerate: failed", out)
  })

  it("a preview outage (every iTunes lookup fails) answers 503 and drops nothing", async () => {
    const u = await world(5)
    for (let i = 0; i < 5; i++) kit.itunes.set(`${u.tag}-n${i}`, null)
    rec("regenerate: source down", await regenerate(u))
  })

  it("D8 (F3): a failed list reset leaves the old list; a failed count restores the old queue even after a full build", async () => {
    const a = await world(12)
    kit.before({ table: "recommendation_cache", method: "PATCH" }, async () => void kit.failing({ table: "users", method: "PATCH" }))
    const resetFails = await regenerate(a)
    await cleanup()
    const b = await world(12)
    const answer = await post("?replace=true")
    kit.failing({ table: "recommendation_cache", method: "HEAD" })
    await kit.runBackground()
    rec("regenerate: D8", { resetFails: { answer: resetFails.answer, list: resetFails.response.list }, countFails: { answer, ...(await state(b)) } })
  })

  it("a normal build (no replace) appends and leaves the old queue alone", async () => {
    const u = await world(12)
    rec("generate: append", await regenerate(u, ""))
  })

  it("a met row resurfaces 7 days on only with no like, pass, save or dismissal", async () => {
    const old: Spec[] = [
      { key: "n0", created: -9, seen: -8 }, // seen 8 days ago, nothing else: comes back
      { key: "n1", created: -7, seen: -6 }, // still in the 7-day cooldown
      { key: "n2", created: -9, seen: -8 }, // liked
      { key: "n3", created: -9, seen: -8, skip: -8 }, // dismissed
      { key: "n4", created: -9, seen: -8 }, // saved
      { key: "n5", created: -9, seen: -8 }, // passed
      { key: "n6", created: -9, expires: -2 }, // expired unseen: picked again
    ]
    const u = await world(10, { old, list: null })
    await admin.from("feedback").insert([{ user_id: u.id, artist_id: u.ids.n2, signal: "thumbs_up" }, { user_id: u.id, artist_id: u.ids.n5, signal: "thumbs_down" }])
    await admin.from("saves").insert({ user_id: u.id, artist_id: u.ids.n4, artist_name: "x" })
    rec("generate: resurface", await regenerate(u, ""))
  })
})

describe("F5: a queue full of cards Underground only hides", () => {
  const live = async (u: U) => (await admin.from("recommendation_cache").select("id", { count: "exact", head: true }).eq("user_id", u.id).is("seen_at", null).gt("expires_at", new Date().toISOString())).count
  const feed = async () => ((await call(readFeed, "GET", "/api/recommendations")).body as { recommendations: unknown[] }).recommendations.length

  it("the build runs and its cards show, and the queue still stops growing", async () => {
    const loud = Array.from({ length: 60 }, (_, i): Spec => ({ key: `loud${i}`, pop: 70, score: 0.95 }))
    const u = await world(25, { old: loud, list: null, fields: { fame_level: 0 } })
    expect(await feed()).toBe(0) // what puts "Building your feed" on screen
    expect((await post()).status).toBe(200)
    await kit.runBackground()
    expect(await feed()).toBe(20)
    expect((await post()).status).toBe(429) // no second build, and no second round of Last.fm calls, within 30 seconds

    // More builds, each with other artists: they stop once 60 cards it can show are waiting.
    const statuses: number[] = []
    for (const prefix of ["p", "q", "r", "s"]) {
      offer(u, prefix, 25)
      await cooldownOff(u)
      statuses.push((await post()).status)
      await kit.runBackground()
    }
    expect(statuses).toEqual([200, 200, 429, 429])
    expect(await live(u)).toBe(60 + 60)

    // Back at Balanced every one of them can be shown, so every one counts.
    await admin.from("users").update({ fame_level: 2, last_generated_at: null }).eq("id", u.id)
    const asked = kit.lastfm.calls.similar.length
    expect((await post()).status).toBe(429)
    expect(kit.lastfm.calls.similar.length).toBe(asked)
  })

  it("a build that finds nobody ends with an answer each time it is asked", async () => {
    const loud = Array.from({ length: 60 }, (_, i): Spec => ({ key: `loud${i}`, pop: 70 }))
    await world(0, { old: loud, list: null, fields: { fame_level: 0 } })
    expect((await post()).status).toBe(503) // the fake's cold start is empty, which reads as an outage; the page shows the message
    expect((await post()).status).toBe(429) // its background part still runs: Try again does not stack a second build on it (#256)
    await kit.runBackground()
    expect((await post()).status).toBe(503) // once it ended, the failed build gave the cooldown back: Try again runs, and ends the same way
  })
})

describe("the weekly job (cron/weekly-feed)", () => {
  const run = async (u: U) => {
    const answer = await call(weeklyFeed, "GET", "/api/cron/weekly-feed")
    const lastGeneratedAt = label((await admin.from("users").select("last_generated_at").eq("id", u.id).single()).data!.last_generated_at, u.t0)
    return { answer, ...(await state(u)), lastGeneratedAt }
  }

  it("full build: the old queue goes after the whole build is in", async () => {
    const u = await world(12)
    rec("weekly: full", await run(u))
  })

  it("thin build (< 5): the old queue stays, the new cards stay, the list is not reset", async () => {
    const u = await world(3)
    rec("weekly: thin", await run(u))
  })

  /** The three ways a build can fail for want of a service; `back` ends the outage. */
  const outages: [string, (u: U) => void, (u: U) => void][] = [
    ["a read the engine needs fails and the build throws", () => kit.failing({ table: "seed_artists", method: "GET" }), () => void (kit.fails = [])],
    ["iTunes answers nothing", (u) => { for (let i = 0; i < 12; i++) kit.itunes.set(`${u.tag}-n${i}`, null) }, () => kit.itunes.clear()],
    ["Last.fm answers nothing", () => kit.lastfm.similars.clear(), (u) => offer(u, "n", 12)],
  ]
  it.each(outages)("D3 (F2): when %s, the next hourly run tries again, and the week still gets one Feed", async (name, down, back) => {
    const u = await world(12)
    const before = await state(u)
    down(u)
    const first = await run(u)
    expect(first.answer.body).toMatchObject({ due: 1, refreshed: 0, failed: 1 })
    expect({ rows: first.rows, list: first.list }).toEqual(before) // the old Feed stays meanwhile
    const again = await run(u) // still down
    expect(again.answer.body).toMatchObject({ due: 1, refreshed: 0, failed: 1 })
    back(u)
    const second = await run(u)
    expect(second.answer.body).toMatchObject({ due: 1, refreshed: 1, failed: 0 })
    expect(second.lastGeneratedAt).toBe("now")
    expect(Object.keys(second.rows).filter((k) => k.startsWith("n"))).toHaveLength(12)
    const third = await run(u)
    expect(third.answer.body).toMatchObject({ due: 0, refreshed: 0, failed: 0 })
    expect({ rows: third.rows, list: third.list }).toEqual({ rows: second.rows, list: second.list })
    // not the stamp: its distance from now varies
    if (name.startsWith("a read")) rec("weekly: D3 failed build", { first: { ...first, lastGeneratedAt: undefined }, second: { answer: second.answer, lastGeneratedAt: second.lastGeneratedAt } })
  })

  it("F2: a build that merely found few artists is not tried again that week", async () => {
    const u = await world(3)
    expect((await run(u)).answer.body).toMatchObject({ due: 1, refreshed: 0, failed: 1 })
    offer(u, "m", 12)
    expect((await run(u)).answer.body).toMatchObject({ due: 0 })
  })

  it("F2: after a failed build, someone who pressed Regenerate meanwhile is left alone, and others go first", async () => {
    const u = await world(12)
    const at = new Date(Date.now() + 1000).toISOString()
    kit.failing({ table: "seed_artists", method: "GET" })
    kit.before({ table: "seed_artists", method: "GET" }, async () => void (await admin.from("users").update({ last_generated_at: at }).eq("id", u.id)))
    await run(u)
    const stamp = async () => Date.parse((await admin.from("users").select("last_generated_at").eq("id", u.id).single()).data!.last_generated_at)
    expect(await stamp()).toBe(Date.parse(at))

    await cooldownOff(u)
    await run(u)
    const wednesday = latestWeekday(new Date(), WEDNESDAY).getTime()
    expect(wednesday - (await stamp())).toBe(1) // due again, behind everyone the job has not reached
  })

  it("D10: anyone who generated since Wednesday began is skipped, even if that build failed; so is someone still onboarding", async () => {
    const u = await world(12)
    await admin.from("users").update({ last_generated_at: new Date().toISOString() }).eq("id", u.id)
    const generatedToday = await run(u)
    await admin.from("users").update({ last_generated_at: null, onboarding_completed_at: null }).eq("id", u.id)
    const onboarding = await run(u)
    rec("weekly: skipped", { generatedToday, onboarding })
  })
})

describe("races between builds and the person", () => {
  it("two Regenerates overlap (the second tab retries after the cooldown): A's late rows land after B's replace", async () => {
    const u = await world(10)
    const first = await post("?replace=true")
    const [bgA] = kit.takeBackground()
    const afterA = await state(u)
    // B starts later than A's rows: B asks Last.fm for other names and the cooldown has passed.
    offer(u, "m", 10)
    await cooldownOff(u)
    const second = await post("?replace=true")
    const [bgB] = kit.takeBackground()
    const afterB = await state(u)
    await bgA()
    const afterBgA = await state(u)
    await bgB()
    rec("race: two Regenerates", { first, second, afterA, afterB, afterBgA, final: await state(u) })
  })

  it("rating an old card: before the build writes, before the drop, between drop and settle", async () => {
    const u = await world(3) // thin: the settle restores what it can
    kit.before({ table: "recommendation_cache", method: "POST" }, async () => void (await rateOne("o1", u)))
    kit.before({ table: "recommendation_cache", method: "PATCH" }, async () => void (await rateOne("o2", u, "thumbs_down")))
    const answer = await post("?replace=true")
    const afterResponse = await state(u)
    await rateOne("o3", u) // the card is expired by now and can still be rated
    await kit.runBackground()
    rec("race: rating during a replace", { answer, afterResponse, final: await state(u) })
  })

  it("D7: rating new cards fast during a thin build brings the old cards back", async () => {
    const u = await world(7) // tier 1 writes 5; the user rates 3 of them before the settle counts, so 2 + the rest...
    const answer = await post("?replace=true")
    const newRows = Object.keys((await rowsOf(u))).filter((k) => k.startsWith("n"))
    for (const k of newRows.slice(0, 3)) await call(feedback, "POST", "/api/feedback", { artistId: (await admin.from("artists").select("id").eq("name_lower", `${u.tag}-${k}`).single()).data!.id, signal: "thumbs_up" })
    // finish() has NOT run yet: only the first batch is in, 3 of its cards are rated, so < 5 unseen remain
    const [bg] = kit.takeBackground()
    const afterRating = await state(u)
    kit.background.push(bg)
    await kit.runBackground()
    rec("race: D7 rate new cards", { answer, rated: newRows.slice(0, 3), afterRating, final: await state(u) })
  })

  it("Return to Feed during a replace: the fresh created_at survives the drop, the changed expiry the restore", async () => {
    const u = await world(3)
    kit.before({ table: "recommendation_cache", method: "PATCH" }, async () => void (await call(returnToFeed, "DELETE", `/api/dismiss/${u.ids.oDismissed}`, undefined, { artistId: u.ids.oDismissed })))
    const answer = await post("?replace=true")
    const afterResponse = await state(u)
    await kit.runBackground()
    rec("race: Return to Feed during a replace", { answer, afterResponse, final: await state(u) })
  })

  it("weekly job during a visit: the old card is expired, still ratable, and the next load shows the new Feed", async () => {
    const u = await world(12)
    await call(weeklyFeed, "GET", "/api/cron/weekly-feed")
    const afterJob = await state(u)
    const like = await rateOne("o1", u)
    const feed = (await call(readFeed, "GET", "/api/recommendations")).body as { recommendations: { name: string }[] }
    rec("race: weekly job during a visit", { afterJob, like, rowAfterLike: (await rowsOf(u)).o1, firstCards: feed.recommendations.slice(0, 3).map((c) => c.name.slice(u.tag.length + 1)), list: await listOf(u) })
  })

  it("#352: a weekly build that ends after the person pressed Regenerate leaves the list that Regenerate made", async () => {
    const u = await world(12)
    let regenerated: string[] | null = null
    // The weekly build is full and about to replace the queue; meanwhile a Regenerate finishes and its list is saved by a visit.
    kit.before({ table: "recommendation_cache", method: "HEAD" }, async () => {
      offer(u, "m", 12)
      await cooldownOff(u)
      expect((await post("?replace=true")).status).toBe(200)
      await kit.runBackground()
      await call(readFeed, "GET", "/api/recommendations")
      regenerated = await listOf(u)
    })
    await call(weeklyFeed, "GET", "/api/cron/weekly-feed")
    expect(regenerated).not.toBeNull()
    expect(await listOf(u)).toEqual(regenerated)
  })

  it("D11: a build running during a genre change writes old-genre cards, and the change wipes nothing", async () => {
    const u = await world(8, { fields: { selected_genres: ["rock"] } })
    kit.before({ table: "recommendation_cache", method: "POST" }, async () => void (await call(settings, "PATCH", "/api/settings", { selectedGenres: ["jazz"] })))
    const answer = await post("?replace=true")
    await kit.runBackground()
    rec("race: D11 genre change during a build", { answer, ...(await state(u)) })
  })

  it("the account is deleted while after() runs: the writes fail and nothing throws", async () => {
    const u = await world(8)
    const answer = await post("?replace=true")
    await admin.from("users").delete().eq("id", u.id)
    await kit.runBackground() // resolves: errors are caught and logged
    rec("race: account deleted during after()", { answer, rows: await rowsOf(u) })
  })

  it("the colour pass writes whole artist_data, so it undoes a change made after its read (a known shortcut)", async () => {
    const u = await newUser()
    await seedRows(u, [{ key: "a", image: "https://img.example.com/a.jpg" }]) // one row: with two, which write the hook meets first is a race
    const name = async (k: string) => ((await admin.from("recommendation_cache").select("artist_data").eq("user_id", u.id).eq("artist_id", u.ids[k]).single()).data!.artist_data as { name: string; artist_color?: string })
    kit.before({ table: "recommendation_cache", method: "PATCH" }, async () => void (await admin.from("recommendation_cache").update({ artist_data: { ...(await name("a")), name: "renamed meanwhile" } }).eq("user_id", u.id).eq("artist_id", u.ids.a)))
    await runColorPass(createServiceClient(), u.id)
    rec("race: colour pass vs rewrite", named(u, { a: await name("a") }))
  })

  it("D9: a failed read in the colour pass is ignored: no colours, no error", async () => {
    const u = await newUser()
    await seedRows(u, [{ key: "a", image: "https://img.example.com/a.jpg" }])
    kit.failing({ table: "recommendation_cache", method: "GET", has: "select=artist_id,artist_data&" })
    await runColorPass(createServiceClient(), u.id)
    const { data } = await admin.from("recommendation_cache").select("artist_data").eq("user_id", u.id).eq("artist_id", u.ids.a).single()
    rec("race: D9 colour pass read fails", { colour: (data!.artist_data as { artist_color?: string }).artist_color ?? null })
  })
})
