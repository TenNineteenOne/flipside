/**
 * The new `FeedQueue` module against the old code it will replace (#288, design step 4), on the real schema.
 * `parity` seeds the same rows twice (the bystander too), runs the same steps through the old code and then the new,
 * and compares the answer, every database request (its filters and its body, in order), the rows, the saved list and
 * the log lines. Nothing is recorded: the old code is the expected result. Goes away with the old code (step 10).
 *
 * The two adapters say how each caller will use the module. `oldQueue` calls the frozen code. Where that is part of a
 * route it calls the route, and only the queue's own requests count (`only`). `writeScored` is closed over inside the
 * engine, so its source text is cut out of engine.ts and run as it stands (`oldWriter`).
 */
import fs from "node:fs"
import path from "node:path"
import ts from "typescript"
import { afterEach, describe, expect, it, vi } from "vitest"
import { admin, call, cleanup, countingClient, kit, label, listOf, newUser, previewTrack, quietBystander, rowsOf, seedRows, type Match, type Req, type Spec, type U } from "./check-kit"
import { FeedQueue, type LiveRow } from "."
import { expireAndPrune, visibleArtistIds } from "./nightly"
import { DELETE as returnToFeed } from "@/app/api/dismiss/[artistId]/route"
import { GET as mbBackfill } from "@/app/api/cron/mb-backfill/route"
import { GET as nightly } from "@/app/api/cron/recommendations/route"
import { POST as generate } from "@/app/api/recommendations/generate/route"
import { POST as save } from "@/app/api/saves/route"
import { loadStats } from "@/app/(app)/stats/stats-data"
import { extractArtistColor } from "@/lib/colour-extraction"
import { dbError } from "@/lib/errors"
import { getHistoryPage } from "@/lib/history/query"
import { isEligibleForCooldown, preloadExclusionRows } from "@/lib/recommendation/exclusions"
import { loadFeed } from "@/lib/recommendation/feed-list"
import { dropOldQueue, isFullBuild, restoreOldQueue, runColorPass } from "@/lib/recommendation/refresh-feed"
import { loadPassCut } from "@/lib/recommendation/pass-cut"
import type { ScoredArtist } from "@/lib/recommendation/types"
import { onTasteChanged } from "@/lib/taste-change"

const DAY = 86_400_000
const DAYM = 1440
const IMG = "https://img.example.com/x.jpg"
const CACHE = "recommendation_cache"

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

// ── Old and new behind one interface ─────────────────────────────────────────

interface Writer { write(items: ScoredArtist[]): Promise<number>; has(id: string): boolean; readonly requeued: number; readonly failed: boolean }

/** The engine's `writeScored`, cut out of engine.ts with the state it closes over. */
const oldWriter = (() => {
  const src = fs.readFileSync(path.join(__dirname, "../recommendation/engine.ts"), "utf8")
  const [from, to] = ["  const now = new Date()\n  const expiresAt = new Date(now)\n", "  // ── Tier 1 (blocking)"].map((s) => src.indexOf(s))
  if (from < 0 || to < from) throw new Error("writeScored is no longer where this check cuts it out of engine.ts")
  const code = `function open(supabase, userId, source, isEligibleForCooldown) {
    ${src.slice(from, to)}
    return { write: writeScored, has: (id) => writtenIds.has(id), get requeued() { return requeued }, get failed() { return writeError } }
  }`
  return new Function(`${ts.transpile(code, { target: ts.ScriptTarget.ES2022 })}; return open`)() as (s: unknown, userId: string, source: string, eligible: typeof isEligibleForCooldown) => Writer
})()

const oldQueue = (userId: string) => {
  const db = countingClient()
  const drop = async (since: number) => {
    const stamp = await dropOldQueue(db, userId, since)
    return { settle: async () => { if (!(await isFullBuild(db, userId, since))) await restoreOldQueue(db, userId, stamp) } }
  }
  const exclusionReads = async () => {
    const { seen, skipped, ...others } = preloadExclusionRows(db, userId) // starts all six reads at once
    await Promise.all(Object.values(others))
    return { seen: await seen, skipped: await skipped }
  }
  return {
    load: (o?: { keep?: boolean }) => loadFeed(db, userId, o),
    isFull: async () => {
      const res = await call(generate, "POST", "/api/recommendations/generate")
      return { full: res.status === 429, failed: vi.mocked(console.error).mock.calls.some((c) => String(c[0]).includes("failed to check queue limit")) }
    },
    metIds: async () => ids((await exclusionReads()).seen),
    metCount: async () => (await loadStats(db, userId)).totalDiscovered,
    dismissed: async () => ids((await exclusionReads()).skipped),
    metPage: async (p: { offset: number; limit: number }) => {
      const { history, hasMore } = await getHistoryPage(db, userId, p)
      return { rows: history.map((h) => [h.artist_id, h.artist_data.name, h.score, h.why, h.signal === "dismissed"] as unknown[]), hasMore }
    },
    writer: (source: string): Writer => oldWriter(db, userId, source, isEligibleForCooldown),
    replaceNow: drop,
    replaceIfFull: async (since: number) => {
      const fresh = await isFullBuild(db, userId, since)
      if (fresh) await dropOldQueue(db, userId, since)
      return fresh
    },
    paint: (): Promise<unknown> => runColorPass(db, userId),
    markSeen: async (id: string): Promise<void> => void (await call(save, "POST", "/api/saves", { artistId: id })),
    returnToFeed: async (id: string) => (await call(returnToFeed, "DELETE", `/api/dismiss/${id}`, undefined, { artistId: id })).status,
    invalidate: () => onTasteChanged(db, userId, { kind: "settings", fields: ["selectedGenres"] }),
    expireAndPrune: async () => (await call(nightly, "GET", "/api/cron/recommendations")).body,
  }
}
type Queue = ReturnType<typeof oldQueue>

const newQueue = (userId: string): Queue => {
  const db = countingClient()
  const q = new FeedQueue(db, userId)
  return {
    load: (o) => q.load(o),
    isFull: async () => {
      const { full, error } = await q.isFull()
      return { full, failed: !!error }
    },
    metIds: async () => ids(await q.met(new Date(Date.now() - 7 * DAY))),
    metCount: async () => (await q.met()).data.length,
    dismissed: async () => ids(await q.dismissed()),
    metPage: async (p) => {
      const { rows, hasMore } = await q.metPage(p)
      return { rows: rows.map((r) => [r.artist_id, (r.artist_data as { name: string }).name, r.score, r.why, !!r.skip_at]), hasMore }
    },
    writer: (source) => q.writer(source),
    replaceNow: (since) => q.replaceNow(since),
    replaceIfFull: (since) => q.replaceIfFull(since),
    paint: () => q.paint((rows) => colours(db, rows)).then(() => undefined),
    markSeen: (id) => q.markSeen(id),
    returnToFeed: async (id) => {
      const failed = await q.returnToFeed(id)
      return failed ? dbError(failed.error, `dismiss/${failed.step}`).status : 204
    },
    invalidate: () => q.invalidate(),
    expireAndPrune: async () => {
      try {
        return { success: true, ...(await expireAndPrune(db, new Date())) }
      } catch (err) {
        console.error("[cron/recommendations] Expire error:", (err as Error).message)
        return { error: "An unexpected error occurred" }
      }
    },
  }
}

/** What runColorExtraction does between the read and the writes: the stored colours, plus one for each row without. */
async function colours(db: ReturnType<typeof countingClient>, rows: LiveRow[]) {
  const { data } = await db.from("artists").select("id, artist_color").in("id", rows.map((r) => r.artist_id))
  const out = new Map((data ?? []).map((a) => [a.id as string, a.artist_color as string | null]))
  for (const r of rows) {
    const image = (r.artist_data as { imageUrl?: string }).imageUrl
    const has = out.get(r.artist_id)
    if (image && (!has || has === "#8b5cf6")) out.set(r.artist_id, await extractArtistColor(image))
  }
  return out
}

const ids = (read: { data: { artist_id: string }[] | null; error?: { message: string } | null }) => ({ artists: (read.data ?? []).map((r) => r.artist_id), error: read.error?.message ?? null })

// ── The comparison ───────────────────────────────────────────────────────────

interface Case {
  fields?: Record<string, unknown>
  seed: (u: U) => Promise<unknown>
  /** The same steps for both sides. What it returns is compared. */
  run: (q: Queue, u: U) => Promise<unknown>
  /** Which requests count. Default: every one to the queue table, users and the RPCs. */
  only?: (r: Req) => boolean
  /** Compare the log lines (default). Off where the old side is a whole route that logs more. */
  logs?: false
}

async function side(open: (userId: string) => Queue, c: Case) {
  const lines: string[] = []
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => void lines.push(`${m}: ${a.map((x) => (x instanceof Error ? x.message : String(x))).join(" ")}`))
  const u = await newUser(c.fields)
  await c.seed(u)
  kit.clearCounts()
  const answer = await c.run(open(u.id), u).then((value) => ({ value }), (err: Error & { code?: string }) => ({ threw: err.message, code: err.code }))
  const requests = kit.requests.filter(c.only ?? ((r) => [CACHE, "users"].includes(r.table) || r.table.startsWith("rpc/")))
  const names = new Map(Object.entries(u.ids).map(([k, id]) => [id, k]))
  const plain = (v: unknown) =>
    JSON.stringify(v ?? null)
      .replaceAll(u.id, "USER").replaceAll(`${u.tag}-`, "")
      .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, (id) => names.get(id) ?? "?")
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:\d\d)/g, (t) => label(t, u.t0))
  const out = {
    answer: JSON.parse(plain(answer)),
    // The columns a read asks for may differ (one method serves several old reads); what it answered is compared.
    requests: requests.map((r) => ({ to: plain(`${r.method} ${r.table}${r.query.replace(/select=[^&]*&?/, "")}`), body: r.body && JSON.parse(plain(JSON.parse(r.body))) })),
    rows: await rowsOf(u),
    list: await listOf(u).catch(() => "no such user"),
    logs: c.logs === false ? [] : lines.map(plain).sort(),
  }
  vi.restoreAllMocks()
  await cleanup()
  return out
}

async function parity(c: Case) {
  const old = await side(oldQueue, c)
  expect(old.requests.length, "the old side made no request that counts: the case compares nothing").toBeGreaterThan(0)
  expect(await side(newQueue, c)).toEqual(old)
  return old
}

// ── Seeds and steps ──────────────────────────────────────────────────────────

const many = (n: number, f: (i: number) => Partial<Spec> = () => ({})): Spec[] => Array.from({ length: n }, (_, i) => ({ key: `r${String(i).padStart(2, "0")}`, from: `s${i % 3}`, ...f(i) }))
const setList = (u: U, keys: string[] | null) => admin.from("users").update({ feed_artist_ids: keys && keys.map((k) => u.ids[k]) }).eq("id", u.id)
const rate = (u: U, key: string, skip = false) => {
  const now = new Date().toISOString()
  return admin.from(CACHE).update({ seen_at: now, ...(skip ? { skip_at: now } : {}) }).eq("user_id", u.id).eq("artist_id", u.ids[key])
}
const seeded = (specs: Spec[], list?: string[]) => async (u: U) => {
  await seedRows(u, specs)
  if (list) await setList(u, list)
}
const nameless = (u: U, key: string) => admin.from(CACHE).update({ artist_data: { id: u.ids[key] } }).eq("user_id", u.id).eq("artist_id", u.ids[key])
/** Every state a row can be in, `a` and `c` waiting. No key starts with "b": those names are the bystander's own. */
const STATES: Spec[] = [
  { key: "a", created: -1, score: 0.9, image: IMG }, { key: "c", created: -1, score: 0.8, image: IMG, from: "x" },
  { key: "expired", created: -5, expires: -1, score: 0.95, image: IMG },
  { key: "met", created: -9, seen: -1, score: 0.99, image: IMG }, { key: "metLongAgo", created: -9, seen: -8, score: 0.7, image: IMG },
  { key: "dismissed", created: -11, seen: -10, skip: -10, score: 0.98, image: IMG }, { key: "skipOnly", created: -2, skip: -1, score: 0.97, image: IMG },
]
const item = (u: U, key: string, score = 0.5): ScoredArtist => ({
  artist: { id: u.ids[key], name: `${u.tag}-${key}`, genres: ["indie"], imageUrl: null, popularity: 33, topTracks: [previewTrack(key)] } as unknown as ScoredArtist["artist"],
  score, why: { sourceArtists: ["w"], genres: ["g"], friendBoost: [] }, source: "parity",
})
/** Artists that exist but have no queue row. */
async function roster(u: U, keys: string[]) {
  const rows = keys.map((k) => ({ id: (u.ids[k] = crypto.randomUUID()), name: `${u.tag}-${k}`, name_lower: `${u.tag}-${k}`, genres: ["indie"], popularity: 33 }))
  const { error } = await admin.from("artists").insert(rows)
  if (error) throw new Error(error.message)
}
const wrote = async (w: Writer, u: U, keys: string[]) => ({ new: await w.write(keys.map((k) => item(u, k))), requeued: w.requeued, failed: w.failed, has: keys.filter((k) => w.has(u.ids[k])) })
const fail = (match: Match) => kit.failing(match)

// ── The checks ───────────────────────────────────────────────────────────────

describe("load", () => {
  const load = (q: Queue) => q.load()
  const cases: [string, Case][] = [
    ["no list yet, every row state", { seed: seeded(STATES), run: load }],
    ["every row state on the list", { seed: seeded(STATES, STATES.map((s) => s.key)), run: load }],
    ["nothing to save the second time", { seed: seeded(many(5)), run: async (q) => [await q.load(), await q.load()] }],
    ["a deleted row gives its place up", { seed: async (u) => { await seeded(many(24), many(20).map((s) => s.key))(u); await admin.from(CACHE).delete().eq("user_id", u.id).eq("artist_id", u.ids.r03) }, run: load }],
    ["8 of 20 unrated: the list stays", { seed: seeded(many(25, (i) => (i < 12 ? { seen: -1 } : {})), many(20).map((s) => s.key)), run: load }],
    ["7 of 20 unrated: a new list", { seed: seeded(many(25, (i) => (i < 13 ? { seen: -1 } : {})), many(20).map((s) => s.key)), run: load }],
    ["7 of 20 unrated, keep", { seed: seeded(many(25, (i) => (i < 13 ? { seen: -1 } : {})), many(20).map((s) => s.key)), run: (q) => q.load({ keep: true }) }],
    ["Underground: loud ones hidden unless rated, 60 rows read", { fields: { fame_level: 0 }, seed: seeded([...many(59, (i) => ({ pop: i === 1 ? 50 : 51, score: 1 - i / 1000, seen: i === 0 ? -1 : null })), { key: "q1", score: 0.2 }, { key: "q2", score: 0.1 }, { key: "q3", score: 0.05 }], ["r00", "r01", "r02"]), run: load }],
    ["the user row is gone", { seed: async (u) => { await seedRows(u, many(2)); await admin.from("users").delete().eq("id", u.id) }, run: load }],
    ["a partial preview read never saves", { seed: seeded([{ key: "a" }, { key: "legacy", bare: true }]), run: (q) => (fail({ table: "artist_tracks_cache", method: "GET" }), q.load()) }],
    ["a list of 20 with a card left out of a partial read is not filling", { seed: seeded(many(20, (i) => ({ bare: i === 5 })), many(20).map((s) => s.key)), run: (q) => (fail({ table: "artist_tracks_cache", method: "GET" }), q.load()) }],
    ["8 of 20 unrated, but one has no card to show: a new list", { seed: seeded(many(25, (i) => (i < 12 ? { seen: -1 } : { bare: i === 15 })), many(20).map((s) => s.key)), run: load }],
    ["a row without a name, on the list", { seed: async (u) => { await seeded(many(6), ["r00", "r01"])(u); await nameless(u, "r01") }, run: load }],
    ["a row without a name in the reserve does not take the last place", { seed: async (u) => { await seeded(many(21), many(19).map((s) => s.key))(u); await nameless(u, "r19") }, run: load }],
    ["the list is reset between read and save", { seed: seeded(many(4), ["r00", "r01"]), run: (q, u) => (kit.before({ table: "users", method: "PATCH" }, () => Promise.resolve(setList(u, null))), q.load()) }],
    ["another tab saved a first list meanwhile", { seed: seeded(many(3)), run: (q, u) => (kit.before({ table: "users", method: "PATCH" }, () => Promise.resolve(setList(u, ["r02"]))), q.load()) }],
    ["the list keeps changing: 3 tries", { seed: seeded(many(3)), run: (q, u) => { let n = 0; kit.beforeEvery({ table: "users", method: "PATCH" }, () => Promise.resolve(setList(u, [`r0${n++ % 3}`]))); return q.load() } }],
    ["the users read fails", { seed: seeded(many(3), ["r00"]), run: (q) => (fail({ table: "users", method: "GET" }), q.load()) }],
    ["the queue read fails", { seed: seeded(many(3), ["r00"]), run: (q) => (fail({ table: CACHE, has: "order=score" }), q.load()) }],
    ["the listed read fails", { seed: seeded(many(3), ["r00"]), run: (q) => (fail({ table: CACHE, has: "artist_id=in." }), q.load()) }],
    ["the save fails", { seed: seeded(many(3)), run: (q) => (fail({ table: "users", method: "PATCH" }), q.load()) }],
  ]
  it.each(cases)("%s", async (_, c) => void (await parity(c)))
})

describe("isFull", () => {
  const only = (r: Req) => r.method === "HEAD"
  const cases: [string, Spec[], boolean?][] = [
    ["59 live rows, and expired, met and dismissed ones", [...many(57), ...STATES.filter((s) => s.key !== "skipOnly")]],
    ["60 live rows, one of them dismissed but unseen", [...many(57), ...STATES]],
    ["the count fails", many(60), true],
  ]
  it.each(cases)("%s", async (_, specs, failing) => {
    const r = await parity({ seed: seeded(specs), run: (q) => (failing && fail({ table: CACHE, method: "HEAD" }), q.isFull()), only, logs: false })
    expect(r.answer.value).toEqual({ full: specs.length === 64, failed: !!failing })
  })
  it("F5: rows that Underground only hides count", async () => void (await parity({ fields: { fame_level: 0 }, seed: seeded(many(60, () => ({ pop: 70 }))), run: (q) => q.isFull(), only, logs: false })))
})

describe("met, dismissed, metPage", () => {
  const seen = (r: Req) => r.table === CACHE && r.method === "GET" && /seen_at=/.test(r.query)
  const skipped = (r: Req) => r.table === CACHE && r.method === "GET" && /skip_at=not/.test(r.query)
  /** 7 days less 5 minutes, and 5 minutes more. */
  const EDGE: Spec[] = [7, 90].flatMap((d) => [-5, 5].map((m) => ({ key: `${d}d${m}`, minutes: true, expires: 30 * DAYM, created: -d * DAYM - m, seen: -d * DAYM - m })))
  /** The database orders these by row id, which is random: named, and sorted. */
  const named = (u: U, r: { artists: string[]; error: unknown }) => ({ ...r, artists: r.artists.map((id) => Object.keys(u.ids).find((k) => u.ids[k] === id)).sort() })

  it("met in 7 days: both sides of the edge", async () => {
    const r = await parity({ seed: seeded([...STATES, ...EDGE]), run: async (q, u) => named(u, await q.metIds()), only: seen })
    expect(r.answer.value.artists).toEqual(["7d-5", "met"])
  })
  it("met at any time", async () => {
    const r = await parity({ seed: seeded([...STATES, ...EDGE]), run: (q) => q.metCount(), only: seen })
    expect(r.answer.value).toBe(7)
  })
  it("met in 90 days gives the dates the pass-cut read, one `not null` filter apart", async () => {
    const u = await newUser()
    await seedRows(u, [...STATES, ...EDGE])
    await admin.from("feedback").insert({ user_id: u.id, artist_id: u.ids.met, signal: "thumbs_down" })
    const query = () => kit.requests.filter(seen).at(-1)!.query.replace(/select=[^&]*&/, "").replace(/T[\d:.]+Z/, "")
    const pre = preloadExclusionRows(countingClient(), u.id)
    await Promise.all(Object.values(pre))
    await loadPassCut(countingClient(), u.id, pre)
    const old = query()
    const { data } = await new FeedQueue(countingClient(), u.id).met(new Date(Date.now() - 90 * DAY))
    expect(query().replace("seen_at=not.is.null&", "")).toBe(old)
    expect(data.length).toBe(6)
    expect(data.every((r) => r.seen_at)).toBe(true)
  })
  it("dismissed", async () => {
    const r = await parity({ seed: seeded(STATES), run: async (q, u) => named(u, await q.dismissed()), only: skipped })
    expect(r.answer.value.artists).toEqual(["dismissed", "skipOnly"])
  })

  it.each([["met", false], ["met", true], ["dismissed", false], ["dismissed", true]])("%s pages 1100 rows; second page failing: %s", async (which, failing) => {
    const r = await parity({
      seed: seeded(Array.from({ length: 1100 }, (_, i): Spec => ({ key: `r${i}`, seen: -1, skip: -1 }))),
      run: async (q) => {
        if (failing) fail({ table: CACHE, method: "GET", has: "id=gt." })
        const { artists, error } = await (which === "met" ? q.metIds() : q.dismissed())
        return { n: artists.length, error }
      },
      only: which === "met" ? seen : skipped,
      logs: false, // the old side starts the other exclusion reads too
    })
    expect(r.answer.value).toEqual(failing ? { n: 1000, error: "injected failure" } : { n: 1100, error: null })
  })

  const page = (r: Req) => r.table === CACHE
  it.each([[0, 2], [2, 2], [2, 3], [0, 5], [5, 5]])("metPage offset %i limit %i", async (offset, limit) =>
    void (await parity({ seed: seeded([...STATES, { key: "m1", seen: -3 }, { key: "m2", seen: -2 }]), run: (q) => q.metPage({ offset, limit }), only: page })))
  it("metPage throws on a failed read", async () =>
    void (await parity({ seed: seeded(STATES), run: (q) => (fail({ table: CACHE, method: "GET" }), q.metPage({ offset: 0, limit: 5 })), only: page })))
})

describe("writer", () => {
  const ALL = [...STATES.map((s) => s.key), "n1", "n2"]
  const seed = async (u: U) => { await seedRows(u, STATES); await roster(u, ["n1", "n2", "n3"]) }
  const read = { table: CACHE, method: "GET", has: "artist_id=in." }
  const patch = (u: U, key: string) => ({ table: CACHE, method: "PATCH", has: u.ids[key] })
  const cases: [string, Case["run"], Case["seed"]?][] = [
    ["every row state, and new artists", (q, u) => wrote(q.writer("s"), u, ALL)],
    ["nothing to write", (q, u) => wrote(q.writer("s"), u, []).then(async (r) => [r, await wrote(q.writer("s"), u, ["n1"])])],
    ["the best score wins when an artist comes twice", (q, u) => { const w = q.writer("s"); return w.write([item(u, "n1", 0.2), item(u, "n1", 0.6), item(u, "n1", 0.4), item(u, "a", 0.3), item(u, "a", 0.1)]).then((n) => [n, w.requeued]) }],
    ["the first wins when an artist comes twice with the same score", (q, u) => q.writer("s").write(["first", "second"].map((from) => ({ ...item(u, "n1"), why: { sourceArtists: [from], genres: [], friendBoost: [] } })))],
    ["an artist written earlier in the run is left out", async (q, u) => { const w = q.writer("s"); return [await wrote(w, u, ["n1", "a"]), await wrote(w, u, ["n1", "a", "n2", "c"]), await wrote(w, u, ["n1"])] }],
    ["a second run writes them all again", async (q, u) => [await wrote(q.writer("s"), u, ALL), await wrote(q.writer("t"), u, ALL)]],
    ["the read fails: nothing is written, and the run stays marked", async (q, u) => { const w = q.writer("s"); fail(read); const first = await wrote(w, u, ALL); kit.fails = []; return [first, await wrote(w, u, ["n3"]), await wrote(q.writer("t"), u, ["n1"])] }],
    ["the insert fails: the rewrites still land, and a retry can write", async (q, u) => { const w = q.writer("s"); fail({ table: CACHE, method: "POST" }); const first = await wrote(w, u, ALL); kit.fails = []; return [first, await wrote(w, u, ["n1"])] }],
    ["one rewrite fails", (q, u) => { fail(patch(u, "c")); return wrote(q.writer("s"), u, ALL) }],
    ["rated before the read", (q, u) => { kit.before(read, () => Promise.resolve(rate(u, "a"))); return wrote(q.writer("s"), u, ALL) }],
    ["dismissed before the read", (q, u) => { kit.before(read, () => Promise.resolve(rate(u, "a", true))); return wrote(q.writer("s"), u, ALL) }],
    ["rated between the read and the rewrite", (q, u) => { kit.before(patch(u, "a"), () => Promise.resolve(rate(u, "a"))); return wrote(q.writer("s"), u, ALL) }],
    ["a met one that is met again between the read and the rewrite", (q, u) => { kit.before(patch(u, "metLongAgo"), () => Promise.resolve(rate(u, "metLongAgo"))); return wrote(q.writer("s"), u, ALL) }],
    ["dismissed between the read and the rewrite", (q, u) => { kit.before(patch(u, "a"), () => Promise.resolve(admin.from(CACHE).update({ skip_at: new Date().toISOString() }).eq("user_id", u.id).eq("artist_id", u.ids.a))); return wrote(q.writer("s"), u, ALL) }],
    ["the account is deleted meanwhile", async (q, u) => { await admin.from("users").delete().eq("id", u.id); return wrote(q.writer("s"), u, ALL) }],
  ]
  it.each(cases)("%s", async (_, run, seedOther) => void (await parity({ seed: seedOther ?? seed, run })))

  it("met 7 days ago: 5 minutes before the edge stays, 5 minutes after comes back", async () => {
    const r = await parity({
      seed: seeded([-5, 5].map((m) => ({ key: `e${m}`, minutes: true, expires: 30 * DAYM, created: -9 * DAYM, seen: -7 * DAYM - m }))),
      run: (q, u) => wrote(q.writer("s"), u, ["e-5", "e5"]),
    })
    expect(r.answer.value).toMatchObject({ new: 1, has: ["e5"] })
  })

  it("one clock per run: the time the writer was opened, on every row, whichever write it came with", async () => {
    const r = await parity({
      seed,
      run: async (q, u) => {
        const opening = Date.now()
        const w = q.writer("s")
        const opened = Date.now()
        await admin.from("users").select("id").limit(1) // a round trip, so a clock taken later shows
        await admin.from("users").select("id").limit(1)
        await wrote(w, u, ["n1", "a"])
        await wrote(w, u, ["n2", "c", "expired"])
        const { data } = await admin.from(CACHE).select("created_at, expires_at").eq("user_id", u.id).eq("source", "parity")
        const times = [...new Set(data!.map((x) => Date.parse(x.created_at)))]
        return { rows: data!.length, clocks: times.length, atOpening: times.every((t) => t >= opening && t <= opened), days: [...new Set(data!.map((x) => (Date.parse(x.expires_at) - Date.parse(x.created_at)) / DAY))] }
      },
    })
    expect(r.answer.value).toEqual({ rows: 5, clocks: 1, atOpening: true, days: [30] })
  })
})

describe("replaceNow and settle, replaceIfFull", () => {
  /** `n` new rows, as a build that began at the returned time leaves them. */
  const built = async (u: U, n: number, prefix = "n") => {
    const since = Date.now()
    await seedRows(u, Array.from({ length: n }, (_, i) => ({ key: `${prefix}${i}`, score: 0.6 - i / 100 })))
    kit.clearCounts()
    return since
  }
  const seed = seeded([...STATES, { key: "minuteOld", created: -1, minutes: true, expires: 30 * DAYM }], ["a", "c"])
  const list = async (u: U) => ({ rows: await rowsOf(u), list: await listOf(u) })
  const regenerate = async (q: Queue, u: U, n: number, between?: () => PromiseLike<unknown>) => {
    const { settle } = await q.replaceNow(await built(u, n))
    const dropped = await list(u)
    await between?.()
    await settle()
    return dropped
  }
  const step = {
    drop: { table: CACHE, method: "PATCH", has: "expires_at=gt." },
    reset: { table: "users", method: "PATCH" },
    count: { table: CACHE, method: "HEAD" },
    restore: { table: CACHE, method: "PATCH", has: "expires_at=eq." },
  }
  const cases: [string, Case["run"]][] = [
    ["5 new: the old ones stay away", (q, u) => regenerate(q, u, 5)],
    ["4 new: the old ones return", (q, u) => regenerate(q, u, 4)],
    ["the drop fails", (q, u) => (fail(step.drop), regenerate(q, u, 4))],
    ["the list reset fails", (q, u) => (fail(step.reset), regenerate(q, u, 5))],
    ["the count fails after a full build", (q, u) => (fail(step.count), regenerate(q, u, 5))],
    ["the restore fails", (q, u) => (fail(step.restore), regenerate(q, u, 4))],
    ["rated just before the drop", (q, u) => (kit.before(step.drop, () => Promise.resolve(rate(u, "a"))), regenerate(q, u, 4))],
    ["rated between drop and settle", (q, u) => regenerate(q, u, 4, () => rate(u, "a"))],
    ["new cards rated before settle count as missing (D7)", (q, u) => regenerate(q, u, 5, () => rate(u, "n0"))],
    ["Return to Feed before the drop", (q, u) => (kit.before(step.drop, () => q.returnToFeed(u.ids.dismissed)), regenerate(q, u, 4))],
    ["Return to Feed between drop and settle", (q, u) => regenerate(q, u, 4, () => q.returnToFeed(u.ids.dismissed))],
    ["a genre change between drop and settle", (q, u) => regenerate(q, u, 4, () => q.invalidate())],
    ["a Feed read between drop and settle", (q, u) => regenerate(q, u, 4, () => q.load())],
    ["the account is deleted between drop and settle", async (q, u) => { const { settle } = await q.replaceNow(await built(u, 4)); await admin.from("users").delete().eq("id", u.id); return settle() }],
    ["replaceIfFull with 5 new", async (q, u) => q.replaceIfFull(await built(u, 5))],
    ["replaceIfFull with 4 new", async (q, u) => q.replaceIfFull(await built(u, 4))],
    ["replaceIfFull when the count fails", async (q, u) => (fail(step.count), q.replaceIfFull(await built(u, 5)))],
    ["replaceIfFull when the drop fails", async (q, u) => (fail(step.drop), q.replaceIfFull(await built(u, 5)))],
  ]
  it.each(cases)("%s", async (_, run) => void (await parity({ seed, run })))

  it.each(["A first", "B first"])("two overlapping replaces, both thin, settled %s", async (order) =>
    void (await parity({
      seed,
      run: async (q, u) => {
        const a = await q.replaceNow(await built(u, 3, "a"))
        await admin.from("users").select("id").limit(1) // so the two stamps differ
        const b = await q.replaceNow(await built(u, 3, "z"))
        for (const r of order === "A first" ? [a, b] : [b, a]) await r.settle()
      },
    })))

  it("a build's own late rows count, and the drop leaves them", async () =>
    void (await parity({
      seed: async (u) => { await seed(u); await roster(u, ["n1", "n2", "n3", "n4", "n5"]) },
      run: async (q, u) => {
        const since = Date.now()
        const w = q.writer("s")
        const first = await wrote(w, u, ["n1", "n2", "c"])
        const { settle } = await q.replaceNow(since)
        const second = await wrote(w, u, ["n3", "n4", "expired"])
        await settle()
        return [first, second]
      },
    })))

  it("replaceNow waits for the list reset", async () => {
    const r = await parity({
      seed,
      run: async (q, u) => {
        let release!: () => void, reached!: () => void
        const gate = new Promise<void>((res) => (release = res))
        const atReset = new Promise<void>((res) => (reached = res))
        kit.before(step.reset, () => (reached(), gate))
        let done = false
        const p = q.replaceNow(await built(u, 5)).then(() => (done = true))
        await atReset
        for (let i = 0; i < 6; i++) await admin.from("users").select("id").limit(1)
        const doneWhileHeld = done
        release()
        await p
        return { doneWhileHeld }
      },
    })
    expect(r.answer.value).toEqual({ doneWhileHeld: false })
  })
})

describe("paint", () => {
  const only = (r: Req) => r.table === CACHE
  const seed = async (u: U) => {
    // `paint` reads newest first: no two live rows of the same age, or the order of the writes is up to the database.
    await seedRows(u, [...STATES, { key: "coloured", image: IMG }, { key: "default", image: IMG }, { key: "has", image: IMG }, { key: "changed", image: IMG }, { key: "defaultNoImage" }, { key: "noImage" }].map((r, i) => ({ ...r, created: -1 - i })))
    for (const [key, color] of [["coloured", "#112233"], ["default", "#8b5cf6"], ["has", "#336699"], ["changed", "#445566"], ["defaultNoImage", "#8b5cf6"]]) await admin.from("artists").update({ artist_color: color }).eq("id", u.ids[key])
    // `has` holds the artist's colour already; `changed` holds one the artist no longer has
    for (const key of ["has", "changed"]) {
      const { data } = await admin.from(CACHE).select("artist_data").eq("user_id", u.id).eq("artist_id", u.ids[key]).single()
      await admin.from(CACHE).update({ artist_data: { ...data!.artist_data, artist_color: "#336699" } }).eq("user_id", u.id).eq("artist_id", u.ids[key])
    }
  }
  // Two lines the old code does not log: `paint` hands its read error back, and logs a colour it could not write.
  const cases: [string, Case][] = [
    ["every row state and colour", { seed, run: (q) => q.paint(), only }],
    ["nothing live", { seed: seeded([{ key: "met", seen: -1, image: IMG }]), run: (q) => q.paint(), only }],
    ["160 live rows: the 150 newest", { seed: seeded(Array.from({ length: 160 }, (_, i): Spec => ({ key: `r${i}`, created: -i * 4, minutes: true, expires: 30 * DAYM, image: IMG }))), run: (q) => q.paint(), only }],
    ["the read fails", { seed, run: (q) => (fail({ table: CACHE, method: "GET" }), q.paint()), only }],
    ["a write fails", { seed, run: (q) => (fail({ table: CACHE, method: "PATCH" }), q.paint()), only, logs: false }],
    ["a row is changed between the read and the write (a known shortcut)", { seed: seeded([{ key: "a", image: IMG }]), run: (q, u) => (kit.before({ table: CACHE, method: "PATCH" }, () => Promise.resolve(admin.from(CACHE).update({ artist_data: { name: "changed" } }).eq("user_id", u.id))), q.paint()), only }],
  ]
  it.each(cases)("%s", async (_, c) => void (await parity(c)))

  it("hands a failed read to the caller, and catches a rejecting coloursFor", async () => {
    const u = await newUser()
    await seedRows(u, STATES)
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const q = new FeedQueue(countingClient(), u.id)
    expect(await q.paint(() => Promise.reject(new Error("no colours")))).toBeNull()
    expect(log).toHaveBeenCalledWith("[generate] decoration-task failed", expect.any(Error))
    fail({ table: CACHE, method: "GET" })
    expect(await q.paint(async () => new Map())).toMatchObject({ message: "injected failure" })
  })
})

describe("what the person does", () => {
  const mine = (r: Req) => (r.table === CACHE && r.method !== "GET") || r.table === "rpc/rpc_clear_dismiss_v2" || (r.table === "users" && r.method === "PATCH")
  const rowsKeys = ["a", "expired", "dismissed", "missing"]
  const seed = async (u: U) => { await seeded(STATES, ["a", "c"])(u); await roster(u, ["missing"]) }
  it.each(rowsKeys)("markSeen and returnToFeed on %s", async (key) => {
    await parity({ seed, run: (q, u) => q.markSeen(u.ids[key]), only: mine, logs: false })
    await parity({ seed, run: (q, u) => q.returnToFeed(u.ids[key]), only: mine })
  })
  const cases: [string, Case["run"]][] = [
    ["markSeen: the write fails", (q, u) => (fail({ table: CACHE, method: "PATCH" }), q.markSeen(u.ids.a))],
    ["returnToFeed: the stamp fails", (q, u) => (fail({ table: CACHE, method: "PATCH" }), q.returnToFeed(u.ids.dismissed))],
    ["returnToFeed: the RPC fails", (q, u) => (fail({ table: "rpc/rpc_clear_dismiss_v2" }), q.returnToFeed(u.ids.dismissed))],
    ["invalidate", (q) => q.invalidate()],
    ["invalidate: the delete fails, so the list stays", (q) => (fail({ table: CACHE, method: "DELETE" }), q.invalidate())],
    ["invalidate: the reset fails", (q) => (fail({ table: "users", method: "PATCH" }), q.invalidate())],
  ]
  it.each(cases)("%s", async (_, run) => void (await parity({ seed, run, only: mine })))
})

describe("nightly", () => {
  const M = (key: string, created: number, rest: Partial<Spec> = {}): Spec => ({ key, created, minutes: true, expires: 30 * DAYM, ...rest })
  const gone = (key: string, rest: Partial<Spec> = {}) => M(key, -40 * DAYM, { expires: -30 * DAYM - 5, seen: -35 * DAYM, ...rest })
  const seed = async (u: U) => {
    // The bystander is left out: the job rightly works on everyone's rows.
    await seedRows(u, [
      M("inside", -3 * DAYM + 5), M("outside", -3 * DAYM - 5), M("alreadyExpired", -3 * DAYM - 5, { expires: -2 * DAYM }), M("metOld", -4 * DAYM, { seen: -4 * DAYM }),
      gone("prunedInside", { expires: -30 * DAYM + 5 }), gone("pruned"), gone("prunedUnseen", { seen: null }), gone("liked"), gone("saved"), gone("dismissed", { skip: -35 * DAYM }),
    ], { mirror: false })
    await admin.from("feedback").insert({ user_id: u.id, artist_id: u.ids.liked, signal: "thumbs_up" })
    await admin.from("saves").insert({ user_id: u.id, artist_id: u.ids.saved, artist_name: "x" })
  }
  const only = (r: Req) => r.table === "rpc/rpc_prune_recommendation_cache" || (r.table === CACHE && r.method === "PATCH")
  it.each<[string, Match | null]>([
    ["both steps", null],
    ["the expiry fails: nothing is pruned", { table: CACHE, method: "PATCH" }],
    ["the prune fails: logged, nothing is deleted", { table: "rpc/rpc_prune_recommendation_cache" }],
  ])("expireAndPrune: %s", async (_, match) => {
    await expireAndPrune(admin, new Date()) // anything old that other tests left would be counted on the first side only
    await parity({
      seed,
      run: async (q) => {
        if (match) fail(match)
        const answer = await q.expireAndPrune()
        expect(vi.mocked(console.warn).mock.calls.length).toBe(match?.table.startsWith("rpc/") ? 1 : 0)
        return answer
      },
      only, logs: false, // the old side is the whole job, which goes on to other work
    })
  })

  it.each([null, "users", CACHE])("visibleArtistIds, with a failing read of %s", async (table) => {
    const u = await newUser()
    await quietBystander(u)
    await roster(u, ["listed", "twice", "plain"])
    await seedRows(u, STATES)
    await admin.from(CACHE).insert({ user_id: u.id, artist_id: u.ids.twice, artist_data: { name: "twice" }, score: 0.1, why: {}, source: "check", expires_at: new Date(Date.now() + DAY).toISOString() })
    await quietBystander(u)
    await setList(u, ["listed", "twice"])
    if (table) fail({ table, method: "GET" })
    const read = (r: Req) => r.method === "GET" && ((r.table === "users" && r.query.includes("feed_artist_ids")) || r.table === CACHE)
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    kit.clearCounts()
    await call(mbBackfill, "GET", "/api/cron/mb-backfill")
    const old = kit.requests.filter(read).map((r) => [r.table, r.query.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/, "NOW")])
    const failures = log.mock.calls.filter((c) => String(c[0]).includes("priority read failed")).length
    kit.clearCounts()
    const seen = await visibleArtistIds(countingClient(), new Date())
    expect(kit.requests.map((r) => [r.table, r.query.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/, "NOW")])).toEqual(old)
    expect(seen.errors.length).toBe(failures)
    // The route looks its first tier up before anything else, in no fixed order.
    const first = [...new Set(seen.data)]
    expect(kit.mbLookups.slice(0, first.length).sort()).toEqual(first.map((id) => `${u.tag}-${Object.entries(u.ids).find(([, v]) => v === id)![0]}`).sort())
    expect(first.length).toBe(table === null ? 4 : table === "users" ? 3 : 2)
  })
})
