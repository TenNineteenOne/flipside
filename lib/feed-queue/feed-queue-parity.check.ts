/**
 * The new `FeedQueue` module against the old code it will replace (#288, design step 4), on the real schema.
 * `parity` seeds the same rows twice (the bystander too), runs the same steps through the old code and then the new,
 * and compares the answer, every database request (its filters and its body, in order), the rows, the saved list and
 * the log lines. Nothing is recorded: the old code is the expected result. Goes away with the old code (step 10); a section
 * goes earlier, with the caller that was its old side.
 *
 * The two adapters say how each caller will use the module. `oldQueue` calls the frozen code. Where that is part of a
 * route it calls the route, and only the queue's own requests count (`only`). `writeScored` is closed over inside the
 * engine, so its source text is cut out of engine.ts and run as it stands (`oldWriter`).
 */
import fs from "node:fs"
import path from "node:path"
import ts from "typescript"
import { afterEach, describe, expect, it, vi } from "vitest"
import { admin, call, cleanup, countingClient, kit, label, listOf, newUser, previewTrack, rowsOf, seedRows, type Match, type Req, type Spec, type U } from "./check-kit"
import { FeedQueue } from "."
import { DELETE as returnToFeed } from "@/app/api/dismiss/[artistId]/route"
import { dbError } from "@/lib/errors"
import { isEligibleForCooldown } from "@/lib/recommendation/exclusions"
import { loadFeed } from "@/lib/recommendation/feed-list"
import { dropOldQueue, isFullBuild, restoreOldQueue } from "@/lib/recommendation/refresh-feed"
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
  return {
    load: (o?: { keep?: boolean }) => loadFeed(db, userId, o),
    writer: (source: string): Writer => oldWriter(db, userId, source, isEligibleForCooldown),
    replaceNow: drop,
    replaceIfFull: async (since: number) => {
      const fresh = await isFullBuild(db, userId, since)
      if (fresh) await dropOldQueue(db, userId, since)
      return fresh
    },
    returnToFeed: async (id: string) => (await call(returnToFeed, "DELETE", `/api/dismiss/${id}`, undefined, { artistId: id })).status,
    invalidate: () => onTasteChanged(db, userId, { kind: "settings", fields: ["selectedGenres"] }),
  }
}
type Queue = ReturnType<typeof oldQueue>

const newQueue = (userId: string): Queue => {
  const db = countingClient()
  const q = new FeedQueue(db, userId)
  return {
    load: (o) => q.load(o),
    writer: (source) => q.writer(source),
    replaceNow: (since) => q.replaceNow(since),
    replaceIfFull: (since) => q.replaceIfFull(since),
    returnToFeed: async (id) => {
      const failed = await q.returnToFeed(id)
      return failed ? dbError(failed.error, `dismiss/${failed.step}`).status : 204
    },
    invalidate: () => q.invalidate(),
  }
}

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

describe("invalidate", () => {
  const mine = (r: Req) => (r.table === CACHE && r.method !== "GET") || (r.table === "users" && r.method === "PATCH")
  const seed = seeded(STATES, ["a", "c"])
  const cases: [string, Case["run"]][] = [
    ["invalidate", (q) => q.invalidate()],
    ["invalidate: the delete fails, so the list stays", (q) => (fail({ table: CACHE, method: "DELETE" }), q.invalidate())],
    ["invalidate: the reset fails", (q) => (fail({ table: "users", method: "PATCH" }), q.invalidate())],
  ]
  it.each(cases)("%s", async (_, run) => void (await parity({ seed, run, only: mine })))
})
