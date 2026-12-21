/**
 * What a build knows about a person TODAY, on the real schema (#288 candidate 2, design PR 1): who it starts from, who it
 * may show, and how hard "Less like this" cuts. The rules may move to a module, these results may not: recorded/ holds
 * them, right or wrong. Where two places disagree the comment says which row of the design's list it is:
 *   T1 (fixed) a pick's other spelling passed the neighbouring pool   T2 (fixed) a save didn't soften the pass cut
 *   T3 (fixed) curated backups ignored passes   T4 (fixed) a credit led by a passed artist still started a build   T5 so does a passed pick
 *   T6 a played credit makes its lead known, a favourite credit doesn't   T7 softening spares favourites and picks
 *   T8 a pass is dated by seen_at   T9 a changed username keeps the listened rows   T10 genres filled in from history
 *   T11 (fixed) failed reads that looked empty   T12 "met" is by id only   T13 Stats counts likes and saves apart
 *   T14 one play marks a genre as touched   T15 a waiting card is not checked again
 *
 * Every scenario has a bystander with one of each signal (taste-kit.ts). Nothing waits on a clock: the build's own time
 * budgets are taken out below, and Math.random is fixed, or seeded where the draw order is what is recorded.
 *
 * Not held here, only by unit tests here and in lib/recommendation. Port these before deleting them:
 *   - the order of the reasons (passed, listened, liked, cooldown), visible in the engine's log only: gate.test.ts
 *   - the pass cut is worked out afresh for every build, never kept: engine.integration.test.ts ("as many as before once the
 *     pass is undone"). Kept hide lists show here only as missing reads; most tests in that file fail then
 *   - how many cards come from outside the usual, 10 or 5 with favourites: engine.integration.test.ts (#242), engine.test.ts
 *   - "you play" on cards of a Feed topped up from curated artists: engine.integration.test.ts (#242). The plain cases are here
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { admin, call, cleanup, kit, listOf, matches, rowsOf, type U } from "@/lib/feed-queue/check-kit"
import { ago, build, BY, cards, CURATED, curatedFive, dropCurated, giveTaste, nameOf, offerSimilar, offerTags, offerVia, plain, put, rec, roster, setUser, sourceOf, STRANGERS, verdict, world, type Favourite, type Pool, type Taste } from "./taste-kit"
import { buildRecommendations } from "@/lib/recommendation/engine"
import { likedArtists, type SourcePlays } from "@/lib/history/taste"
import { sampleLikes } from "@/lib/recommendation/window"
import { getISOWeekStart } from "@/lib/challenges/engine"
import { loadStats } from "@/app/(app)/stats/stats-data"
import FeedPage from "@/app/(app)/feed/page"
import { POST as generate } from "@/app/api/recommendations/generate/route"
import { DELETE as unsave, POST as save } from "@/app/api/saves/route"
import { POST as feedback } from "@/app/api/feedback/route"
import { DELETE as undo } from "@/app/api/feedback/[artistId]/route"
import { PATCH as settings } from "@/app/api/settings/route"
import coldStart from "@/data/cold-start-seeds.json"
import { createServiceClient } from "@/lib/supabase/server"

// A slow machine must not change a result: wait for every pool and lookup instead of giving up on it.
vi.mock("@/lib/within-budget", () => ({ withinBudget: <T>(p: Promise<T>) => p }))

beforeEach(() => void vi.spyOn(Math, "random").mockReturnValue(0.5))
afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  await cleanup()
  await dropCurated()
})

/** The same sequence every run (mulberry32). */
function seededRandom(seed: number) {
  let s = seed
  vi.spyOn(Math, "random").mockImplementation(() => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), s | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  })
}

const realFetch = globalThis.fetch
/** PostgREST takes and gives at most 1,000 rows at a time. */
const chunks = <T,>(all: T[]) => Array.from({ length: Math.ceil(all.length / 1000) }, (_, i) => all.slice(i * 1000, (i + 1) * 1000))
const round = (n: number) => Number(n.toFixed(4))
/** The ids a read asks for: what it is for, whatever its columns or their order. */
const idsIn = (query: string) => /[?&]id=in\.\(([^)]*)\)/.exec(query)?.[1].split(",") ?? []
const many = (word: string, n: number) => Array.from({ length: n }, (_, i) => `${word} ${String(i + 1).padStart(2, "0")}`)

// ── 1. Starting artists ──────────────────────────────────────────────────────

describe("who a build starts from", () => {
  /**
   * The starting artists, in order: the similar lists asked for before the first second-hop one. Every artist leads to the
   * same single card, so all other work of the build is over quickly. `genres` = the genre lookups made before them; `topUp` =
   * who was asked after them (not in the seeded records: by then the far pool draws from the same Math.random).
   */
  async function starts(u: U, own: Record<string, string[]> = {}) {
    // Reads without an ORDER BY come in whatever order the database likes: sort them, so the seeded draw is all that decides.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const res = await realFetch(input, init)
      if ((init?.method ?? "GET") !== "GET" || String(input).includes("order=")) return res
      const rows: unknown = await res.clone().json().catch(() => null)
      if (!Array.isArray(rows) || !rows[0]?.name) return res
      return Response.json(rows.sort((a, b) => (a.name < b.name ? -1 : 1)))
    })
    await roster(u, ["hop"])
    const lookups = offerTags(u, { own })
    const asked: string[] = []
    let genres: string[] = []
    vi.spyOn(kit.lastfm, "similarArtists").mockImplementation(async (name) => {
      if (asked.length === 0) genres = lookups.filter((l) => l.endsWith(" 20"))
      asked.push(plain(u, name))
      return name === nameOf(u, "hop") ? [] : [{ name: nameOf(u, "hop"), match: 0.5 }]
    })
    const { cards } = await build(u)
    // The build ran to its end: "hop" is the only similar card. A one-card Feed is short, so the reserve (#302) adds far
    // artists from the chosen or listened genres ("genre ..."), after it and never past the build's slots.
    const names = cards.map((c) => c.name)
    expect(names[0]).toBe("hop")
    expect(names.slice(1).every((x) => x.startsWith("genre "))).toBe(true)
    expect(names.length).toBeLessThanOrEqual(1 + 10)
    const n = asked.indexOf("hop")
    expect(n).toBeGreaterThan(0)
    return { starts: asked.slice(0, n), genres, topUp: (every = false) => (every ? asked.slice(n) : [...new Set(asked.slice(n))]).filter((x) => x !== "hop") }
  }
  /** How many places each kind got: names are "<kind> 01". */
  const places = (names: string[]) => names.reduce<Record<string, number>>((n, s) => ({ ...n, [s.split(" ")[0]]: (n[s.split(" ")[0]] ?? 0) + 1 }), {})

  const TEN = ["shoegaze", "boom-bap", "big-band", "bachata", "bolero", "honky-tonk", "acid-house", "classic-soul", "early-music", "dance-pop"]
  const own = Object.fromEntries([...TEN, "bebop"].map((g) => [g, many(`genre ${g}`, 4)]))
  // "both 01" is picked and liked, and takes a like's place; the likes and saves together are the ten that are all sampled
  const giving: Taste = { picks: [...many("pick", 9), "both 01"], likes: [...many("like", 4), "both 01"], saves: many("save", 5) }
  const history: Taste = {
    lastfm: [...many("fav", 9).map((key, i): Favourite => ({ key, score: 2 + i * 6, plays: 50, genres: ["bebop"] })), { key: "old 01", score: 0, plays: 300 }, { key: "fav 10", score: 0, plays: 50 }],
    // two favourites in both sources, one spelled differently: one place each, and the higher score counts
    statsfm: [{ key: "fav 09!", score: 3, plays: 60 }, { key: "fav 10", score: 60, plays: 60 }, { key: "old 02", score: 0, plays: 100 }],
  }

  // The wiki's places table (generation-engine.md). T10: with one chosen genre the favourites' "bebop" fills up the list
  // that is looked up, but the held place is still the chosen genre's.
  it.each<[string, Taste, Record<string, number>]>([
    ["10 places, with history", { ...giving, ...history, genres: ["shoegaze"] }, { fav: 5, pick: 2, liked: 2, genre: 1 }],
    ["10 places, history but no chosen genre", { ...giving, ...history }, { fav: 5, pick: 3, liked: 2 }],
    ["10 places, no history", { ...giving, genres: ["shoegaze"] }, { pick: 5, liked: 4, genre: 1 }],
    ["15 places, with history", { ...giving, ...history, genres: TEN }, { fav: 7, pick: 4, liked: 3, genre: 1 }],
    ["15 places, no history", { ...giving, genres: TEN }, { pick: 8, liked: 6, genre: 1 }],
  ])("%s", async (name, taste, expected) => {
    const u = await world(taste)
    seededRandom(1)
    const got = await starts(u, own)
    rec(`starts: ${name}`, got)
    const { like = 0, save: saved = 0, both = 0, ...rest } = places(got.starts)
    expect({ ...rest, liked: like + saved + both }).toEqual(expected)
  })

  it("only saves: the five curated artists join, so one save can't narrow the Feed to its neighbours", async () => {
    const u = await world({ saves: ["save 01"] })
    seededRandom(2)
    rec("starts: one save", await starts(u))
    await cleanup()
    const known = await world({ saves: ["save 01"], lastfm: [{ key: "fav 01", score: 5, plays: 50 }] }) // with a favourite they stay out
    seededRandom(2)
    rec("starts: one save and a favourite", await starts(known))
  })

  it("only old favourites: they start the Feed after all, most played first in the odds", async () => {
    const u = await world({ lastfm: many("old", 14).map((key, i) => ({ key, score: 0, plays: 100 + i * 100 })) })
    seededRandom(3)
    rec("starts: old favourites", await starts(u))
    await cleanup()
    const mixed = await world({ lastfm: [...many("now", 7), ...many("old", 8)].map((key) => ({ key, score: key.startsWith("now") ? 1 : 0, plays: 1000 })) })
    seededRandom(3)
    const got = await starts(mixed)
    rec("starts: current and old favourites", got)
    expect(places(got.starts)).toEqual({ now: 7, old: 3 }) // the old ones only for places the current ones leave
  })

  it("a passed artist never starts a build, nor does a credit they lead, whatever else speaks for it; a pick still does (T5)", async () => {
    // the pass sits on one roster record, the like and the save on another of the same name (#168)
    const u = await world({
      passes: ["pick passed", "like passed", "save passed", "fav passed", "genre passed", "lead passed"],
      picks: ["pick passed", "pick kept", "~lead passed & ~pick guest"], likes: ["like passed#2", "like kept"],
      saves: ["save passed#2", "save kept", "~lead passed & ~saved guest"],
      lastfm: [{ key: "fav passed", score: 90, plays: 900 }, { key: "fav kept", score: 1, plays: 9 }, { key: "~lead passed & ~fav guest", score: 1, plays: 9 }],
      genres: ["shoegaze"],
    })
    seededRandom(4)
    const got = await starts(u, { shoegaze: ["genre passed", "genre kept", "~lead passed & ~genre guest"] })
    rec("starts: passed artists", got)
    // T4 (#313): the credits a passed artist leads are out, as a save, a favourite or a genre's artist; the picked one stays (T5)
    expect([...got.starts].sort()).toEqual(["fav kept", "genre kept", "lead passed & pick guest", "like kept", "pick kept", "pick passed", "save kept"])
  })

  it("of more than ten likes and saves, a sample of ten that holds for the week", async () => {
    const u = await world({ likes: many("like", 7), saves: [...many("save", 6), "passed"], passes: ["passed"] }) // a passed one takes no place in the sample
    const now = Date.now()
    vi.spyOn(Date, "now").mockReturnValue(now) // one moment for both sides: the week can't turn in between
    const ids = async (t: string) => (await admin.from(t).select("id, artist_id").eq("user_id", u.id).order("id")).data!.map((r) => r.artist_id as string)
    const sampled = async () => {
      await starts(u)
      const read = kit.requests.find((r) => r.table === "artists" && idsIn(r.query).length > 0 && !idsIn(r.query).includes(u.ids.passed))
      return idsIn(read!.query).sort()
    }
    const first = await sampled()
    expect(first).toHaveLength(10)
    expect(first).toEqual(sampleLikes([...(await ids("feedback")), ...(await ids("saves"))].filter((id) => id !== u.ids.passed), u.id).sort())
    expect(await sampled()).toEqual(first)
    // the draw itself, on a fixed person and date
    const letters = [..."abcdefghijklmnop"]
    const week = (d: string, user = "user-1") => (vi.spyOn(Date, "now").mockReturnValue(Date.parse(d)), sampleLikes(letters, user).join(""))
    rec("starts: the like sample", { monday: week("2026-12-21"), sameWeek: week("2026-12-23T23:59Z"), nextWeek: week("2026-12-24T00:01Z"), otherUser: week("2026-12-21", "user-2") })
  })

  it("T3: the curated backups skip a passed artist and refill to five: next to a save, on a cold start, a top-up and a softened build", async () => {
    const start = async (t: Taste) => { const u = await world(t); return { u, got: await starts(u) } }
    const cold = (await start({})).got.starts // with Math.random fixed at 0.5 every build draws these five
    await cleanup()
    const id = crypto.randomUUID()
    await put("artists", [{ id, name: cold[0], name_lower: cold[0].toLowerCase(), genres: ["indie"], popularity: 30 }])
    const passing = async (t: Taste) => {
      const u = await world(t)
      await put("feedback", [{ user_id: u.id, artist_id: id, signal: "thumbs_down" }])
      return u
    }
    const out: Record<string, unknown> = { passed: cold[0], "cold start": (await starts(await passing({}))).starts }
    await cleanup()
    out["with a save"] = (await starts(await passing({ saves: ["save 01"] }))).starts
    await cleanup()
    const toppedUp = await starts(await passing({ lastfm: [{ key: "fav 01", score: 5, plays: 50 }] }))
    out["top-up"] = toppedUp.topUp()
    await cleanup()
    vi.mocked(kit.lastfm.similarArtists).mockRestore()
    const u = await passing({ picks: ["seed"], plays: { "p eleven": 11 } })
    offerSimilar(u, ["p eleven"])
    const softened = await build(u)
    out.softened = { filters: softened.softened, asked: kit.lastfm.calls.similar.map((n) => plain(u, n)) }
    rec("starts: T3 curated", out)
    // The passed one is dropped from the whole draw and the five refilled from its next artist: the other four stay, in order.
    const kept = cold.slice(1)
    const five = (names: string[]) => names.slice(-5)
    expect(out["cold start"]).toHaveLength(5)
    expect((out["cold start"] as string[]).slice(0, 4)).toEqual(kept)
    expect(out["cold start"]).not.toContain(cold[0])
    expect(out["with a save"]).not.toContain(cold[0])
    expect((out["with a save"] as string[]).slice(1, 5)).toEqual(kept)
    expect(out["with a save"]).toHaveLength(6)
    // The passed artist is still asked about once: the pass cut looks up who resembles them. Not a second time as a backup.
    const timesAsked = (names: string[]) => names.filter((n) => n === cold[0]).length
    const softenedAsked = (out.softened as { asked: string[] }).asked
    expect(five(toppedUp.topUp(true)).slice(0, 4)).toEqual(kept)
    expect(five(softenedAsked).slice(0, 4)).toEqual(kept)
    expect(timesAsked(toppedUp.topUp(true))).toBe(1)
    expect(timesAsked(softenedAsked)).toBe(1)
  })

  it("T3: with every curated artist passed on, the five of the draw stay", async () => {
    const cold = (await world({}).then((u) => starts(u))).starts
    await cleanup()
    const names = coldStart.seeds.map((x) => x.name)
    const ids = names.map(() => crypto.randomUUID())
    await put("artists", names.map((name, i) => ({ id: ids[i], name, name_lower: name.toLowerCase(), genres: ["indie"], popularity: 30 })))
    const u = await world({})
    await put("feedback", ids.map((artist_id) => ({ user_id: u.id, artist_id, signal: "thumbs_down" })))
    const got = (await starts(u)).starts
    rec("starts: T3 curated, all passed", got)
    expect(got).toEqual(cold)
  })
})

// ── 2. Who is hidden, per pool ───────────────────────────────────────────────

/**
 * Per signal: the same record ("one"), an artist with two records of which the resolver lands on the other ("two"),
 * another spelling, a credit they lead, a credit where they come second.
 */
const forms = (s: string) => [`${s} one`, `${s} two`, `${s} one!`, `~${s} one & ~${s} guest`, `~${s} guest & ~${s} one`]
const both = (s: string) => [`${s} one`, `${s} two`]
const plays = (keys: string[], n: number) => Object.fromEntries(keys.map((k) => [k, n]))
const favs = (keys: string[], score: number, n: number): Favourite[] => keys.map((key) => ({ key, score, plays: n }))

describe("who a build hides", () => {
  const groups: Record<string, { signals: string[]; taste: Taste }> = {
    "picked, liked, passed": { signals: ["picked", "liked", "passed"], taste: { picks: ["seed", ...both("picked")], likes: both("liked"), passes: both("passed") } },
    // "start" = came in through the chosen genre and starts this build: nothing the person said about them
    "saved, dismissed, starting": { signals: ["saved", "dismissed", "start"], taste: { picks: ["seed"], saves: both("saved"), dismissed: both("dismissed") } },
    // T12: "met" hides one record, so its other record, spelling and credits come back
    "played, played by name, met": { signals: ["played", "named", "met"], taste: { picks: ["seed"], plays: plays(both("played"), 6), namePlays: plays(both("named"), 6), met: plays(both("met"), 6) } },
    "favourite, old favourite": { signals: ["fav", "old"], taste: { picks: ["seed"], lastfm: favs(both("fav"), 5, 9), statsfm: favs(both("old"), 0, 200) } },
  }
  const cases = (["similar", "background", "neighbouring", "far"] as const).flatMap((pool) => Object.keys(groups).map((g) => [pool, g] as const))

  it.each(cases)("%s: %s", async (pool, group) => {
    const { signals, taste } = groups[group]
    const u = await world({ ...taste, genres: ["shoegaze"] })
    const offered = signals.flatMap(forms)
    await roster(u, [...offered, ...signals.map((s) => `${s} two#2`)])
    offerVia(u, pool, offered, [...BY, ...STRANGERS], { own: { shoegaze: signals.includes("start") ? both("start") : [] } })
    const { byName, others, ...got } = await verdict(u, offered)
    rec(`hidden: ${pool}: ${group}`, got)
    // Every other name was looked up in this very pool; the similar list leaves out the build's own starting names first.
    if (pool === "neighbouring" || pool === "far") expect(got.neverLookedUp).toEqual([])
    expect(new Set(Object.values(got.shown))).toEqual(new Set([sourceOf(pool)]))
    // What only the bystander said hides nobody, and all of them still fit in the 20.
    expect(others).toEqual([...BY, ...STRANGERS].sort())
    if (signals.includes("met")) expect(byName["met two"].artistId).toBe(u.ids["met two#2"]) // the resolver did land on the other record
  })
})

// ── Reruns and cold starts ───────────────────────────────────────────────────

/**
 * A build that finds nobody runs again with up to 10 plays allowed, and then once more from five curated artists. With
 * nothing to start from it uses those five at once (up to 5 plays). Everything else that hides an artist must still do so.
 */
describe("who a rerun and a cold start hide", () => {
  const known: Taste = {
    passes: ["passed one"], dismissed: ["dismissed one"], met: { "met one": 2, "passed one": 0 },
    plays: { "p five": 5, "p six": 6, "p ten": 10, "p eleven": 11, "~led one & ~guest": 11 }, namePlays: { "named eleven": 11 },
  }
  const full: Taste = { ...known, picks: ["seed", "picked one"], likes: ["liked one"], saves: ["saved one"], lastfm: favs(["fav one"], 7, 7) }
  const offered = ["p five", "p six", "p ten", "p eleven", "led one", "named eleven", "passed one!", "dismissed one!", "met one"]
  const fuller = [...offered, "picked one", "liked one!", "saved one!", "fav one!"]
  const base = many("other", 12)

  const kinds = {
    // every name of the first run was played 6 times or more
    "softened": { source: "soften_play_threshold", taste: { ...full, plays: { ...known.plays, ...plays(base, 6) }, genres: ["shoegaze"] }, from: ["seed"] },
    "cold-start rerun": { source: "soften_cold_start", taste: full, from: CURATED },
    "cold start": { source: "cold_start", taste: known, from: CURATED },
  }
  const cases: [keyof typeof kinds, Pool][] = [
    ["softened", "similar"], ["softened", "background"], ["softened", "neighbouring"], ["softened", "far"],
    ["cold-start rerun", "similar"], ["cold-start rerun", "background"], ["cold-start rerun", "far"],
    ["cold start", "similar"], ["cold start", "background"], ["cold start", "far"],
  ]
  it.each(cases)("%s: %s", async (kind, pool) => {
    const { source, taste, from } = kinds[kind]
    const five = kind === "softened" ? [] : await curatedFive()
    const u = await world(taste)
    const around = kind === "softened" ? base : [...BY, ...STRANGERS]
    // "p five", "p six" and "fresh" on the first run's own similar list would end the build there
    const list = [...(kind === "cold start" ? offered : fuller), ...five, "fresh"].filter((k) => kind !== "softened" || pool !== "similar" || !["p five", "fresh"].includes(k))
    await roster(u, [...list, ...around])
    offerVia(u, pool, list, around, { from, own: { shoegaze: [] } })
    // A first run that finds one artist, too well known. The 20 more it doesn't get to keep the curated top-up out (T3).
    if (kind === "cold-start rerun") {
      const unknown = many("nobody", 56)
      for (const k of unknown) kit.lastfm.enrichment.set(nameOf(u, k), null)
      offerSimilar(u, [...unknown, "p eleven"])
    }
    kit.lastfm.similars.set(nameOf(u, "passed one"), [{ name: nameOf(u, around[0]), match: 0.5 }])
    const { byName, others, ...got } = await verdict(u, list)
    // the pass cut holds in every run: the first of these resembles a passed artist
    rec(`rerun: ${kind}: ${pool}`, { ...got, scores: { nearPass: round(byName[around[0]].score), other: round(byName[around[1]].score) } })
    expect(got.shown["p five"] ?? got.shown["p ten"]).toBe(sourceOf(pool, source))
    if (pool === "neighbouring" || pool === "far") expect(got.neverLookedUp).toEqual([])
    expect(others).toEqual([...around].sort())
  })

  it.each(["softened", "cold-start rerun", "cold start"] as const)("%s: the names of the verdicts can't be read: no Feed rather than one with a dismissed artist", async (kind) => {
    const u = await world({ ...(kind === "cold start" ? {} : { picks: ["seed"] }), passes: ["passed one"], dismissed: ["dismissed one"], plays: { "p six": 6, "p eleven": 11 } })
    const list = [...STRANGERS, "dismissed one!"]
    await roster(u, list)
    offerSimilar(u, kind === "softened" ? ["p six", "dismissed one!"] : ["p eleven"])
    if (kind !== "softened") for (const f of CURATED) offerSimilar(u, list, f)
    const names = { table: "artists", method: "GET", has: (q: string) => idsIn(q).includes(u.ids["dismissed one"]) }
    const run = { softened: 2, "cold-start rerun": 3, "cold start": 1 }[kind]
    let read = 0
    kit.beforeEvery(names, async () => { if (++read === run) kit.failing(names) })
    const outcome = await build(u).then((b) => b.cards.map((c) => c.name), (e: Error) => e.message)
    // Read once per build instead of once per run, there would be nothing left to fail: then the artist must be hidden.
    if (read >= run) expect(outcome).toMatch(/read failed/)
    else expect(outcome).toEqual(kind === "softened" ? ["p six"] : STRANGERS)
  })
})

describe("whose signals, and how many", () => {
  it.each(["similar", "neighbouring", "far"] as const)("more picks and favourites than starting places: those left out are hidden too (%s)", async (pool) => {
    const picks = many("pick", 14), favourites = many("fav", 8)
    const u = await world({ picks, lastfm: favs(favourites, 5, 9), genres: ["shoegaze"] })
    const spelled = (k: string) => `${k}!`
    const list = [...[...picks, ...favourites].map(spelled), "fresh"]
    await roster(u, [...list, "str a", ...many("other", 12)])
    offerVia(u, pool, list, many("other", 12), { from: [...picks, ...favourites], own: { shoegaze: [] } })
    const { shown, hidden, neverLookedUp } = await verdict(u, list)
    expect(shown).toEqual({ fresh: sourceOf(pool) })
    expect(hidden).toHaveLength(22)
    if (pool !== "similar") expect(neverLookedUp).toEqual([])
  })

  it("more than 200 passes, likes and dismissals together: each one hides its other spelling", async () => {
    const said = { passes: many("passed", 68), likes: many("liked", 68), dismissed: many("dismissed", 68) }
    const u = await world({ picks: ["seed"], ...said })
    // One kind per build: a similar list is read up to 90 names. The Feed keeps the earlier builds' cards.
    const fresh: string[] = []
    for (const [kind, keys] of Object.entries(said)) {
      fresh.push(`fresh ${kind}`)
      const list = [...keys.map((k) => `${k}!`), `fresh ${kind}`]
      await roster(u, list)
      offerSimilar(u, list)
      await build(u)
      expect((await cards(u)).map((c) => c.name)).toEqual([...fresh].sort())
    }
  })

  it("more than 1,000 likes and more than 1,000 saves: the last of each is still hidden", async () => {
    const said = { likes: many("liked", 1001), saves: many("saved", 1001) }
    const u = await world({ picks: ["seed"] })
    for (const keys of Object.values(said)) for (const part of chunks(keys)) await roster(u, part)
    await Promise.all(Object.entries(said).flatMap(([kind, keys]) => chunks(keys).map((part) => giveTaste(u, u.id, { [kind]: part }))))
    const last = async (table: string) => {
      const { data } = await admin.from(table).select("artist_id").eq("user_id", u.id).order("id", { ascending: false }).limit(1)
      return Object.keys(u.ids).find((k) => u.ids[k] === data![0].artist_id)!
    }
    offerSimilar(u, [await last("feedback"), await last("saves"), ...STRANGERS])
    expect((await build(u)).cards.map((c) => c.name)).toEqual(STRANGERS)
  })

  it("two people's builds at once: what one said hides and starts nothing for the other", async () => {
    const z = await world({ picks: ["seed"] }) // made first, so cleaned up first: z's rows point at a's artists
    const a = await world({ picks: ["seed"], passes: ["a passed"], likes: ["a liked"], dismissed: ["a dismissed"], plays: { "a played": 9 }, lastfm: favs(["a fav"], 5, 9) })
    await giveTaste(a, z.id, { passes: ["z passed"], likes: ["z liked"], dismissed: ["z dismissed"], plays: { "z played": 9 }, lastfm: favs(["z fav"], 5, 9) })
    const said = ["dismissed", "fav", "liked", "passed", "played"]
    const list = ["a", "z"].flatMap((p) => said.map((s) => `${p} ${s}`))
    await roster(a, list)
    offerSimilar(a, list)
    kit.lastfm.similars.set(nameOf(z, "seed"), list.map((k) => ({ name: nameOf(a, k), match: 0.5 })))
    await Promise.all([a, z].map((u) => buildRecommendations({ userId: u.id, playThreshold: 5, popularityCurve: 0.95 }).then((r) => r.finish())))
    const shown = async (u: U) => (await cards(u)).map((c) => plain(a, c.name)).sort()
    expect(await shown(a)).toEqual(said.map((s) => `z ${s}`))
    expect(await shown(z)).toEqual(said.map((s) => `a ${s}`))
  })

  it("why a card is there: only artists that all lead from favourites are marked as 'you play'", async () => {
    const u = await world({ picks: ["seed", "played pick"], likes: ["like one"], plays: { "played pick": 50 }, lastfm: favs(["fav one", "fav two"], 5, 50) })
    const from = { "from a pick": ["seed"], "from a much played pick": ["played pick"], "from a like": ["like one"], "from a favourite": ["fav one"], "from two favourites": ["fav one", "fav two"], "from a pick and a favourite": ["seed", "fav one"] }
    await roster(u, Object.keys(from))
    for (const start of new Set(Object.values(from).flat())) offerSimilar(u, Object.entries(from).filter(([, f]) => f.includes(start)).map(([k]) => k), start)
    const got = (await build(u)).cards
    rec("why: you play", Object.fromEntries(got.map((c) => [c.name, { from: c.why.sourceArtists.map((n) => plain(u, n)).sort(), played: c.why.played ?? false }])))
  })
})

// ── 3. Edges ─────────────────────────────────────────────────────────────────

describe("edges of the hide rules", () => {
  it("play counts, met dates, undone verdicts, credits and aliases (T6, T15)", async () => {
    const u = await world({
      picks: ["seed"],
      plays: { "p five": 5, "p six": 6, "p ten": 10, "p eleven": 11, "~cred one & ~cred guest": 9, "alias record": { plays: 9, as: "alias source" }, waiting: 20 },
      lastfm: [{ key: "fav seven", score: 7, plays: 7 }, { key: "~favcred one & ~favcred guest", score: 5, plays: 5 }],
      met: { "met six": 6, "met eight": 8 },
    })
    const offered = ["p five", "p six", "p ten", "p eleven", "cred one", "cred guest", "alias record", "alias source", "fav seven", "favcred one", "~favcred one & ~favcred guest", "met six", "met eight", "undone pass", "undone like", "removed save"]
    await roster(u, offered)
    // through the app's own routes, the way a person takes something back
    for (const [key, signal] of [["undone pass", "thumbs_down"], ["undone like", "thumbs_up"]]) {
      expect((await call(feedback, "POST", "/api/feedback", { artistId: u.ids[key], signal })).status).toBe(200)
      expect((await call(undo, "DELETE", `/api/feedback/${u.ids[key]}`, undefined, { artistId: u.ids[key] })).status).toBeLessThan(300)
    }
    expect((await call(save, "POST", "/api/saves", { artistId: u.ids["removed save"] })).status).toBe(200)
    expect((await call(unsave, "DELETE", "/api/saves", { artistId: u.ids["removed save"] })).status).toBe(200)
    offerSimilar(u, [...BY, ...offered])
    const got = await verdict(u, offered)
    // T15: "waiting" was already on the Feed when 20 plays came in; it stays, untouched.
    rec("edges: normal", { softened: got.softened, shown: got.shown, hidden: got.hidden, hiddenButPreviewed: got.hiddenButPreviewed, waiting: (await rowsOf(u)).waiting })
    expect(got.others).toEqual([...BY].sort())
  })

  it("T7: a softened build allows up to 10 plays; favourites, picks and met artists stay hidden", async () => {
    const u = await world({
      picks: ["seed", "pick one"], plays: { "p six": 6, "p ten": 10, "p eleven": 11, "fav seven": 7 }, lastfm: [{ key: "fav seven", score: 7, plays: 7 }], met: { "met six": 6 },
    })
    const offered = ["p six", "p ten", "p eleven", "fav seven", "fav seven!", "pick one!", "met six"]
    await roster(u, offered)
    offerSimilar(u, offered)
    const { byName, others, ...got } = await verdict(u, offered)
    rec("edges: softened", got)
    expect([Object.keys(byName), others]).toEqual([["p six", "p ten"], []])
  })

  it("which names are read as a credit, and which spellings are the same artist", async () => {
    const u = await world({ picks: ["seed"], plays: { "sep one": 9, solo: 9, "Åse Örn": 9 } })
    const credits = ["&", ",", "x", "×", "vs.", "vs", "with", "feat.", "ft.", "featuring", "(feat.", "X", "and", "+"].map((sep) => `~sep one${sep === "," ? "" : " "}${sep} ~guest`)
    const offered = [...credits, "sep one, Jr.", "~solo & ~guest", "~solo feat. ~guest", "solo, The Creator", "Åse (Örn)", "Ase Orn", "sep  one"]
    await roster(u, offered)
    offerSimilar(u, [...BY, ...offered])
    const got = await verdict(u, offered)
    rec("edges: names", { shown: Object.keys(got.shown), hidden: got.hidden })
    expect(got.others).toEqual([...BY].sort())
  })

  it("who counts as a favourite: the limits, from plays as a history source gives them", async () => {
    const lastfm: SourcePlays[] = [
      ...many("top", 20).map((name) => ({ name, plays: 500 })), { name: "life 100", plays: 100 }, { name: "life 99", plays: 99 }, // places 21 and 22 of a lifetime
      ...many("cur", 49).map((name) => ({ name, year: 60 })), { name: "cur recent", year: 5, recent: 5 }, { name: "cur year", year: 14 }, // 15 against 14: the 50th place
    ]
    const statsfm: SourcePlays[] = [{ name: "life 25", plays: 25 }, { name: "life 24", plays: 24 }, { name: "year 5", year: 5 }, { name: "year 4", year: 4 }, { name: "recent 5", recent: 5 }]
    const u = await world({ picks: ["seed"] })
    const store = (list: SourcePlays[]) => ({ at: ago(0), count: list.length, liked: likedArtists(list.map((a) => ({ ...a, name: nameOf(u, a.name) }))) })
    const taste = { lastfm_taste: store(lastfm), statsfm_taste: store(statsfm) }
    await setUser(u.id, taste)
    const offered = ["top 01", "life 100", "life 99", "cur 01", "cur recent", "cur year", "life 25", "life 24", "year 5", "year 4", "recent 5"]
    await roster(u, offered)
    offerSimilar(u, [...BY, ...offered])
    const got = await verdict(u, offered)
    const scores = Object.fromEntries([...taste.lastfm_taste.liked, ...taste.statsfm_taste.liked].map((a) => [plain(u, a.name), a.score]).filter(([n]) => offered.includes(n as string)))
    rec("edges: favourites", { shown: Object.keys(got.shown), hidden: got.hidden, scores })
    expect(got.others).toEqual([...BY].sort())
  })
})

// ── 4. Failed reads ──────────────────────────────────────────────────────────

describe("a read that fails", () => {
  /** A pass from today that "near pass" resembles, a like, a dismissal, five candidates. */
  async function ready() {
    const u = await world({ picks: ["seed"], passes: ["pass one"], likes: ["like one"], dismissed: ["dis one"], met: { "pass one": 0 }, genres: ["shoegaze"] })
    await roster(u, ["near pass", "p six"], { "p six": { genres: ["bachata"] } })
    await giveTaste(u, u.id, { plays: { "p six": 6 } })
    kit.lastfm.similars.set(nameOf(u, "pass one"), [{ name: nameOf(u, "near pass"), match: 0.9 }])
    offerSimilar(u, ["near pass", ...STRANGERS, "p six"])
    await setUser(u.id, { feed_artist_ids: [u.ids.waiting] })
    return u
  }
  const regenerate = async (u: U) => {
    await setUser(u.id, { last_generated_at: null }) // the 30 s cooldown
    const { status } = await call(generate, "POST", "/api/recommendations/generate?replace=true")
    await kit.runBackground()
    return status
  }
  const failed = () => kit.requests.filter((r) => kit.fails.some((m) => matches(m, r))).length
  const get = (table: string, has?: string | ((query: string) => boolean)) => ({ table, method: "GET", has })
  /** Queue rows seen in about the last `days` days. */
  const metIn = (days: number) => get("recommendation_cache", (q) => {
    const since = /seen_at=gte\.([^&]+)/.exec(q)
    return !!since && Math.abs((Date.now() - Date.parse(since[1])) / 86_400_000 - days) < 1
  })
  /** Names read by id, for all of `these` and none of `others`: that tells what the names are for. */
  const namesOf = (these: string[], others: string[] = []) => get("artists", (q) => {
    const ids = idsIn(q)
    return these.every((id) => ids.includes(id)) && !others.some((id) => ids.includes(id))
  })

  it("a read that decides who to hide or where to start fails the build, and the queue stays as it was", async () => {
    const u = await ready()
    const { "pass one": pass, "like one": like, "dis one": dis } = u.ids
    const cases = {
      "picks": get("seed_artists"),
      "genres and favourites": get("users", "select=selected_genres"),
      "likes": get("feedback", "signal=eq.thumbs_up"),
      "passes": get("feedback", "signal=eq.thumbs_down"),
      "saves": get("saves"),
      "listened": get("listened_artists", "lastfm_artist_name"),
      "met": metIn(7),
      "dismissed": get("recommendation_cache", "skip_at=not.is.null"),
      "names of the likes to start from": namesOf([like], [pass, dis]),
      "names of the passes": namesOf([pass], [like, dis]),
      "names of all verdicts": namesOf([pass, like, dis]),
    }
    const state = async () => ({ rows: await rowsOf(u), list: await listOf(u) })
    const before = await state()
    const out: Record<string, unknown> = {}
    for (const [name, match] of Object.entries(cases)) {
      kit.clearCounts()
      kit.failing(match)
      const status = await regenerate(u)
      expect(failed(), `${name}: the read that should fail was never made`).toBeGreaterThan(0)
      expect(await state(), name).toEqual(before)
      out[name] = { status, failedReads: failed() }
      kit.fails = []
    }
    // the same person and Last.fm, nothing failing: it was the reads
    out["nothing fails"] = { status: await regenerate(u) }
    rec("failing: fatal", { ...out, rows: Object.keys((await state()).rows) })
  })

  it("the pass cut's reads and the far pool's genres only cost a nicety: the build goes on", async () => {
    const out: Record<string, unknown> = {}
    for (const name of ["nothing", "when the passes were given", "names for the pass cut", "genres of the listened artists"]) {
      const u = await ready()
      const tags = offerTags(u, {})
      const logged = vi.spyOn(console, "error")
      const match = {
        nothing: null,
        // T8's date: without it the pass falls back to feedback.created_at, 100 days ago, and no longer counts
        "when the passes were given": metIn(90),
        "names for the pass cut": namesOf([u.ids["pass one"], u.ids["like one"]], [u.ids["dis one"]]),
        "genres of the listened artists": get("listened_artists", "genres"),
      }[name]
      if (match) kit.failing(match)
      const { cards: got } = await build(u)
      if (match) expect(failed(), `${name}: the read that should fail was never made`).toBe(1)
      out[name] = { scores: Object.fromEntries(got.map((c) => [c.name, round(c.score)])), outside: tags.filter((t) => t.endsWith(" 40")), logged: logged.mock.calls.length }
      logged.mockRestore()
      await cleanup()
    }
    rec("failing: forgiven", out)
  })

  it("a hide-list read fails while a slow Last.fm finds nobody: 'nothing found' (503), and no error is left unhandled", async () => {
    const u = await world({ picks: ["seed"] })
    const unhandled: unknown[] = []
    const listener = (e: unknown) => void unhandled.push(e)
    process.on("unhandledRejection", listener)
    let answerNow = () => {}
    const held = new Promise<void>((done) => (answerNow = done))
    const similar = vi.spyOn(kit.lastfm, "similarArtists").mockImplementation(async () => { await held; return [] })
    let open = 0 // database requests not answered yet
    vi.spyOn(globalThis, "fetch").mockImplementation(async (...a) => { open++; return realFetch(...a).finally(() => open--) })
    const turns = async () => { for (let i = 0; i < 20; i++) await new Promise((done) => setImmediate(done)) }
    try {
      kit.failing(get("listened_artists", "lastfm_artist_name"))
      const answer = regenerate(u)
      // Last.fm answers only once the hide list has failed for good
      await vi.waitFor(() => expect([similar.mock.calls.length > 0, failed() > 0, open]).toEqual([true, true, 0]), { timeout: 10_000 })
      await turns()
      answerNow()
      expect(await answer).toBe(503)
      await turns()
    } finally {
      answerNow()
      process.off("unhandledRejection", listener)
    }
    expect(unhandled).toEqual([])
    expect(Object.keys(await rowsOf(u))).toEqual(["waiting"])
  })
})

// ── 5. "Less like this" ──────────────────────────────────────────────────────

describe("the pass cut", () => {
  /** Every candidate has the same fame and one source, so all scores are equal but for the cut. */
  const scores = async (u: U) => Object.fromEntries((await build(u)).cards.map((c) => [c.name, round(c.score)]))
  /**
   * `near` are on the similar list of `key`, spelled with a "!": the cut matches by name key, while a build that starts
   * from `key` (a like, a save) finds only a name Last.fm doesn't know, and so no second source that would raise the score.
   */
  const resembles = (u: U, key: string, ...near: string[]) => {
    kit.lastfm.similars.set(nameOf(u, key), near.map((n) => ({ name: `${nameOf(u, n)}!`, match: 0.5 })))
    for (const n of near) kit.lastfm.enrichment.set(`${nameOf(u, n)}!`, null)
  }

  it("by age and number of passes, near a like, near a save (T2), dated by seen_at (T8)", async () => {
    // Feedback rows are 100 days old here: only the day the card was met makes a pass count.
    const u = await world({
      picks: ["seed"], passes: ["day 0", "day 29", "day 31", "day 89", "day 91", "never met", "again 1", "again 2", "again 3"], likes: ["a like"], saves: ["a save"],
      met: { "day 0": 0, "day 29": 29, "day 31": 31, "day 89": 89, "day 91": 91, "again 1": 1, "again 2": 2, "again 3": 3, "a like": 1, "a save": 1 },
    })
    const near = ["near 0", "near 29", "near 31", "near 89", "near 91", "near undated", "near 0+31", "near 31+89", "near two", "near three", "near four", "near 0, a like", "near 0, a save"]
    await roster(u, near)
    resembles(u, "day 0", "near 0", "near 0+31", "near two", "near three", "near four", "near 0, a like", "near 0, a save")
    resembles(u, "day 29", "near 29", "near two", "near three", "near four")
    resembles(u, "day 31", "near 31", "near 0+31", "near 31+89")
    resembles(u, "day 89", "near 89", "near 31+89")
    resembles(u, "day 91", "near 91")
    resembles(u, "never met", "near undated")
    resembles(u, "again 1", "near three", "near four")
    resembles(u, "again 2", "near four")
    resembles(u, "a like", "near 0, a like")
    resembles(u, "a save", "near 0, a save")
    offerSimilar(u, [...STRANGERS, ...near])
    const got = await scores(u)
    rec("pass cut: scores", got)
    expect(got["near 0, a save"]).toBe(got["near 0, a like"]) // T2: a save softens like a like
    expect(Object.keys(got)).toHaveLength(near.length + STRANGERS.length)
  })

  it("the 20 newest passes and the 10 newest likes count", async () => {
    const passes = many("pass", 21), likes = many("like", 11)
    const days = (keys: string[]) => Object.fromEntries(keys.map((k, i) => [k, i + 1])) // "pass 21" and "like 11" are the oldest
    const u = await world({ picks: ["seed"], passes, likes, met: { ...days(passes), ...days(likes) } })
    const near = ["near pass 20", "near pass 21", "near like 10", "near like 11"]
    await roster(u, near)
    resembles(u, "pass 01", "near like 10", "near like 11")
    resembles(u, "pass 20", "near pass 20")
    resembles(u, "pass 21", "near pass 21")
    resembles(u, "like 10", "near like 10")
    resembles(u, "like 11", "near like 11")
    offerSimilar(u, [...STRANGERS, ...near])
    rec("pass cut: limits", await scores(u))
  })

  it("a far pick that takes the place of a cut artist does not take over the cut; one that resembles a pass gets its own", async () => {
    const u = await world({ picks: ["seed"], passes: ["pass one"], met: { "pass one": 0 } })
    await roster(u, ["near one", "far one", "far near"])
    resembles(u, "pass one", "near one", "far near")
    offerSimilar(u, [...STRANGERS, "near one"])
    offerTags(u, { far: ["far one", "far near"] })
    rec("pass cut: far picks", await scores(u))
  })
})

// ── The far pool: which genres count as touched ──────────────────────────────

describe("genres the far pool stays away from", () => {
  const GENRES = ["big-band", "early-music", "honky-tonk", "bachata", "noise", "boom-bap", "acid-house"]
  it("T14: one play marks a genre as touched; a name without an artist record marks nothing; the two most played genres are left out of the wild cards", async () => {
    const lookups = async (t: Taste, genreOf: Record<string, string> = {}) => {
      const u = await world({ picks: ["seed"], genres: ["shoegaze"] })
      await roster(u, Object.keys(t.plays ?? {}), Object.fromEntries(Object.entries(genreOf).map(([k, g]) => [k, { genres: ["no such genre", g] }])))
      await giveTaste(u, u.id, t)
      offerSimilar(u, STRANGERS)
      const asked = offerTags(u, {})
      await build(u)
      await cleanup()
      return { outside: asked.filter((a) => a.endsWith(" 40")), wild: asked.filter((a) => a.endsWith(" 30")) }
    }
    const touched = Object.fromEntries(GENRES.map((g, i) => [`one ${i}`, g]))
    const got = {
      "nothing played": await lookups({ namePlays: { "name only": 500 } }),
      "seven genres played once, the first two more": await lookups({ plays: { ...plays(Object.keys(touched), 1), "one 0": 40, "one 1": 30 } }, touched),
      "every genre touched": await lookups({ plays: { ...plays(Object.keys(touched), 1), "one 0": 40, "one 3": 11, "one 4": 12, "one 5": 13, more1: 9, more2: 8, more3: 7, more4: 6 } }, { ...touched, more1: "dance-pop", more2: "classic-soul", more3: "folk", more4: "metal" }),
    }
    rec("far: touched genres", got)
    for (const g of Object.values(got)) expect([g.outside.length, g.wild.length]).toEqual([4, 4])
  })
})

describe("genres filled in from history (T10)", () => {
  it("someone who chose none gets their favourites' genre: its neighbours are offered, and it counts as touched", async () => {
    const u = await world({ picks: ["seed"], lastfm: [{ key: "fav one", score: 5, plays: 50, genres: ["bebop"] }] })
    await roster(u, ["neighbour one"])
    offerSimilar(u, [...BY, ...STRANGERS])
    const asked = offerTags(u, { own: { bebop: [] }, neighbouring: ["neighbour one"] })
    const { shown } = await verdict(u, ["neighbour one"])
    rec("far: T10 filled genres", { shown, outside: asked.filter((a) => a.endsWith(" 40")), neighbouring: asked.filter((a) => a.endsWith(" 20")) })
  })
})

// ── 6. Request counts ────────────────────────────────────────────────────────

describe("reads of taste signals per build", () => {
  const everything: Taste = {
    picks: ["seed"], likes: ["like one"], saves: ["save one"], passes: ["pass one"], dismissed: ["dis one"], met: { "pass one": 1 }, plays: { "p six": 6, "p eleven": 11 },
    lastfm: [{ key: "fav one", score: 5, plays: 50 }], genres: ["shoegaze"],
  }
  it("normal, softened once, and a cold-start rerun", async () => {
    const out: Record<string, unknown> = {}
    for (const [name, offered] of [["normal", STRANGERS], ["softened", ["p six"]], ["cold-start rerun", ["p eleven"]]] as const) {
      const u = await world(everything)
      offerSimilar(u, [...offered])
      const { reads, softened, cards: got } = await build(u)
      out[name] = { reads, softened, cards: got.map((c) => c.name) }
      await cleanup()
    }
    rec("reads: normal and softened", out)
  })

  it("8,050 listened rows, 2,050 of them with an artist record: every page is read, the last row still hides", async () => {
    const u = await world({ picks: ["seed"] })
    const recorded = many("heavy", 2050)
    for (const part of chunks(recorded)) await roster(u, part)
    const rows = [
      ...recorded.map((k) => ({ user_id: u.id, artist_id: u.ids[k], source: "lastfm", play_count: 9, lastfm_artist_name: null })),
      ...many("name", 6000).map((k) => ({ user_id: u.id, artist_id: null, source: "lastfm", play_count: 9, lastfm_artist_name: nameOf(u, k) })),
    ]
    await Promise.all(chunks(rows).map((part) => put("listened_artists", part)))
    const { data: last } = await admin.from("listened_artists").select("artist_id").eq("user_id", u.id).not("artist_id", "is", null).order("id", { ascending: false }).limit(1)
    const lastKey = recorded.find((k) => u.ids[k] === last![0].artist_id)!
    offerSimilar(u, [...STRANGERS, lastKey])
    const { reads, cards: got } = await build(u)
    rec("reads: 8,050 listened rows", { reads, cards: got.map((c) => c.name) })
    // a later page that fails is not the end of the list
    kit.failing({ table: "listened_artists", method: "GET", has: (q) => q.includes("lastfm_artist_name") && q.includes("id=gt.") })
    await expect(build(u)).rejects.toThrow(/read failed/)
  })
})

// ── Outside a build: where else the same signals are read ────────────────────

describe("the same signals elsewhere", () => {
  it("T11: a failed count of picks shows the error page, not onboarding", async () => {
    const u = await world({ picks: ["seed", "pick two", "pick three"] }, { onboarding_completed_at: null })
    await admin.from("recommendation_cache").delete().eq("user_id", u.id) // an empty Feed renders the loader
    const open = () => FeedPage().then(() => "the Feed", (e: { digest?: string }) => e.digest ?? String(e))
    const healthy = await open()
    kit.failing({ table: "seed_artists", method: "HEAD" })
    const countFails = await open()
    rec("elsewhere: T11 onboarding", { healthy, countFails })
    expect(countFails).toMatch(/seed_artists read failed/)
    // an empty 404 reads as no error and no count: still a failed read, not zero picks
    kit.fails = []
    kit.failing({ table: "seed_artists", method: "HEAD" }, { bare: true })
    expect(await open()).toMatch(/seed_artists read failed/)
  })

  it("T11: a failed 'is it saved already?' read fails the save instead of counting it twice for the weekly challenge", async () => {
    const u = await world({}, {})
    await roster(u, ["saved"])
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() }) // the week can't turn before the presses
    await put("user_challenges", [{ user_id: u.id, week_start: getISOWeekStart(), challenge_key: "save_five", target_count: 5 }])
    const press = async () => {
      const { status } = await call(save, "POST", "/api/saves", { artistId: u.ids.saved })
      const { data } = await admin.from("user_challenges").select("progress").eq("user_id", u.id).single()
      return { status, progress: data!.progress }
    }
    const out = { first: await press(), again: await press(), againWithFailedRead: null as unknown }
    kit.failing({ table: "saves", method: "GET" })
    out.againWithFailedRead = await press()
    rec("elsewhere: T11 challenge", out)
    expect(out.againWithFailedRead).toEqual({ status: 500, progress: out.again.progress })
  })

  it("T9: clearing the Last.fm name drops the favourites, but what was listened to stays hidden", async () => {
    const u = await world({ picks: ["seed"], plays: { "p six": 6 }, lastfm: [{ key: "fav one", score: 5, plays: 50 }] }, { lastfm_username: "x" })
    const { status } = await call(settings, "PATCH", "/api/settings", { lastfmUsername: "" })
    await roster(u, ["fav one"])
    offerSimilar(u, [...BY, "p six", "fav one"])
    const { shown, hidden } = await verdict(u, ["p six", "fav one"])
    rec("elsewhere: T9 username cleared", { status, shown: Object.keys(shown), hidden })
  })

  it("T13: Stats counts a like and a save apart, and its genres come from likes only", async () => {
    const u = await world({})
    await roster(u, ["like one", "save one"], { "like one": { genres: ["liked genre"] }, "save one": { genres: ["saved genre"] } })
    await giveTaste(u, u.id, { likes: ["like one"], saves: ["save one"] })
    const { totalLikes, totalSaves, topGenres } = await loadStats(createServiceClient(), u.id)
    rec("elsewhere: T13 stats", { totalLikes, totalSaves, topGenres })
  })
})
