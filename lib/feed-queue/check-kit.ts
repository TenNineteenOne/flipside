/**
 * Helpers for the database checks (`*.check.ts`, run by `fv test`; see vitest.db.config.mts).
 *
 * REAL: Postgres, PostgREST with its 1000-row cap, every migration, supabase-js, the route handlers and the
 * lib code under test. FAKED (check-setup.ts): the signed-in user (safeAuth), `after()` (collected here and
 * run by hand), Last.fm, iTunes and Deezer, listening-history pulls, artist pictures and colour extraction.
 * Nothing here waits on a clock: races are interleaved with `kit.before`, which runs a function just before
 * the next matching database request is sent.
 */
import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { createClient } from "@supabase/supabase-js"
import { expect } from "vitest"
import { NextRequest } from "next/server"
import type { Track } from "@/lib/music-provider/types"
import { createFakeLastfm } from "@/lib/recommendation/__fixtures__/fake-lastfm"

const URL_ = process.env.NEXT_PUBLIC_SUPABASE_URL!
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!
const DAY = 86_400_000

// ── Database access ──────────────────────────────────────────────────────────

/** `has`: part of the query string, or a test of it. */
export interface Match { table: string; method?: string; has?: string | ((query: string) => boolean); bare?: boolean }
export interface Req { method: string; table: string; query: string; body: string }
export const matches = (m: Match, r: Req) =>
  m.table === r.table && (!m.method || m.method === r.method) && (!m.has || (typeof m.has === "string" ? r.query.includes(m.has) : m.has(r.query)))

async function dbFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  const u = new URL(href)
  const req: Req = {
    method: (init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase(),
    table: u.pathname.split("/rest/v1/")[1] ?? u.pathname,
    query: decodeURIComponent(u.search),
    body: typeof init?.body === "string" ? init.body : "",
  }
  for (const h of kit.hooks) {
    if (h.done || !matches(h.match, req)) continue
    h.done = !h.every
    await h.run()
  }
  kit.requests.push(req)
  const hit = kit.fails.find((m) => matches(m, req))
  // `bare`: an empty 404, which postgrest-js turns into `error: null, count: null` on a HEAD request.
  if (hit && "bare" in hit) return new Response(null, { status: 404 })
  if (hit) {
    return new Response(JSON.stringify({ message: "injected failure", code: "XX000", details: "", hint: "" }), {
      status: 500,
      headers: { "content-type": "application/json" },
    })
  }
  return fetch(input, init)
}

/** What `createServiceClient()` returns in the code under test: real, but counted and breakable. */
export const countingClient = () =>
  createClient(URL_, KEY, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: dbFetch } })
/** The checks' own client: not counted, never broken. */
export const admin = createClient(URL_, KEY, { auth: { persistSession: false, autoRefreshToken: false } })

// ── Fakes and interleaving ───────────────────────────────────────────────────

const itunes = new Map<string, Track[] | null>()
export const previewTrack = (seed: string): Track => ({
  id: `it-${seed}`,
  spotifyTrackId: null,
  name: `${seed} preview`,
  previewUrl: `https://audio.example.com/${seed}.m4a`,
  durationMs: 30000,
  albumName: "Album",
  albumImageUrl: null,
  source: "itunes",
})

export const kit = {
  userId: "",
  session: () => (kit.userId ? { user: { id: kit.userId } } : null),
  /** after() callbacks the route registered, not yet run. */
  get background(): (() => Promise<void>)[] {
    return ((globalThis as { __fvAfter?: (() => Promise<void>)[] }).__fvAfter ??= [])
  },
  requests: [] as Req[],
  fails: [] as Match[],
  hooks: [] as { match: Match; run: () => Promise<unknown>; done: boolean; every?: boolean }[],
  lastfm: createFakeLastfm(),
  /** artist name -> iTunes answer; null = the lookup failed; default: one playable preview. */
  itunes,
  itunesAnswer: async (name: string): Promise<Track[] | null> => (kit.asked.push(`itunes ${name}`), itunes.has(name) ? itunes.get(name)! : [previewTrack(name)]),
  /** The same for Deezer; default: it has nothing. */
  deezer: new Map<string, Track[] | null>(),
  deezerAnswer: async (name: string): Promise<Track[] | null> => (kit.asked.push(`deezer ${name}`), kit.deezer.has(name) ? kit.deezer.get(name)! : []),
  /** Preview lookups so far, in order: "itunes <artist>", "deezer <artist>". */
  asked: [] as string[],
  /** Run `fn` once, just before the next database request that matches is sent. */
  before(match: Match, fn: () => Promise<unknown>) {
    kit.hooks.push({ match, run: fn, done: false })
  },
  /** Like `before`, but every matching request, not only the next. */
  beforeEvery(match: Match, fn: () => Promise<unknown>) {
    kit.hooks.push({ match, run: fn, done: false, every: true })
  },
  /** While set, the `finish()` of every build rejects (check-setup.ts wraps the engine). */
  finishFails: false,
  /** While set, it never ends. */
  finishHangs: false,
  /** While set, it runs instead of the build's `finish()`: gets the abort signal the build passed and the real `finish(signal)`. */
  finishHook: null as null | ((signal: AbortSignal | undefined, real: () => Promise<void>) => Promise<void>),
  /** Playlists the weekly-playlist job was asked to assemble: how many cards the Feed had each time. */
  assembled: [] as number[],
  /** Artist names the mb-backfill job looked up, in order. */
  mbLookups: [] as string[],
  /** Every request that matches fails with a 500 until `reset()`. */
  failing(match: Match, opts: { bare?: boolean } = {}) {
    kit.fails.push(opts.bare ? { ...match, bare: true } : match)
  },
  /** Take the after() callbacks so far, to run them one at a time and in an order of the check's choosing. */
  takeBackground(): (() => Promise<void>)[] {
    return kit.background.splice(0)
  },
  clearCounts() {
    kit.requests.length = 0
  },
  /** Run what the routes handed to after(), the way the platform does once the response is out. */
  async runBackground() {
    while (kit.background.length) await kit.background.shift()!()
  },
  reset() {
    kit.userId = ""
    kit.background.length = 0
    kit.requests = []
    kit.fails = []
    kit.hooks = []
    kit.finishFails = false
    kit.finishHangs = false
    kit.finishHook = null
    kit.assembled = []
    kit.mbLookups = []
    kit.lastfm.reset()
    itunes.clear()
    kit.deezer.clear()
    kit.asked = []
  },
  /** Requests so far, as { "table METHOD": n }, sorted, for the table(s) named (all when none). */
  counts(...tables: string[]): Record<string, number> {
    const out: Record<string, number> = {}
    for (const r of kit.requests) {
      if (tables.length && !tables.includes(r.table)) continue
      out[`${r.table} ${r.method}`] = (out[`${r.table} ${r.method}`] ?? 0) + 1
    }
    return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)))
  },
}

// ── Calling routes ───────────────────────────────────────────────────────────

export interface Answer { status: number; body: unknown }

/** Call a route handler as the signed-in `kit.userId` would (same-origin, JSON). */
export async function call(handler: unknown, method: string, url: string, body?: unknown, params?: Record<string, string>): Promise<Answer> {
  const req = new NextRequest(`http://localhost:3000${url}`, {
    method,
    headers: { origin: "http://localhost:3000", "content-type": "application/json", authorization: `Bearer ${process.env.CRON_SECRET ?? ""}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const res = await (handler as (...a: unknown[]) => Promise<Response>)(req, ...(params ? [{ params: Promise.resolve(params) }] : []))
  const text = await res.text()
  let parsed: unknown = text || null
  try { parsed = text ? JSON.parse(text) : null } catch { /* plain text */ }
  return { status: res.status, body: parsed }
}

// ── Users, artists and rows ──────────────────────────────────────────────────

export interface Spec {
  /** Short name used in records; the artist is called `<tag>-<key>`. */
  key: string
  /** Days from now (negative = past). Defaults: created now, expires +30, never seen. */
  created?: number
  expires?: number
  seen?: number | null
  skip?: number | null
  pop?: number
  score?: number
  /** No previews baked into artist_data (a legacy row): the card needs the artist_tracks_cache read. */
  bare?: boolean
  /** artist_data.imageUrl, so the colour pass has something to read a colour from. */
  image?: string
  /** The row's `source` column and `why.sourceArtists[0]` (the Feed interleaves by it). */
  source?: string
  from?: string
  /** Minutes instead of days for the three times above (races and just-inside edges). */
  minutes?: boolean
}

export interface U {
  id: string
  tag: string
  /** The bystander: a second user whose rows and list must come out of every scenario exactly as they went in. */
  by: string
  /** key -> artist uuid, for every artist this scenario made. */
  ids: Record<string, string>
  t0: number
  /** The bystander's rows as last seen to be right; null until the first seedRows. */
  bySnap: string | null
}

const made: U[] = []

export async function newUser(fields: Record<string, unknown> = {}): Promise<U> {
  const id = randomUUID()
  const by = randomUUID()
  const tag = `q${id.slice(0, 8)}`
  const now = new Date().toISOString()
  // The bystander generated today, so the weekly job leaves it alone.
  for (const row of [{ id, onboarding_completed_at: now, ...fields }, { id: by, onboarding_completed_at: now, last_generated_at: now }]) {
    const { error } = await admin.from("users").insert(row)
    if (error) throw new Error(`newUser: ${error.message}`)
  }
  const u: U = { id, tag, by, ids: {}, t0: Date.now(), bySnap: null }
  made.push(u)
  kit.userId = id
  return u
}

/** Everything of the bystander's that a build, a card action or the cron for someone else must not touch. */
async function bystanderState(u: U): Promise<string> {
  const q = async (t: string, cols: string, col = "user_id") => {
    const { data, error } = await admin.from(t).select(cols).eq(col, u.by).order(col === "id" ? "id" : "artist_id")
    if (error) throw new Error(`bystander ${t}: ${error.message}`)
    return data
  }
  const user = await q("users", "feed_artist_ids, last_generated_at, selected_genres, fame_level", "id")
  const { data: arts } = await admin.from("artists").select("name_lower, artist_color, image_url, popularity").like("name_lower", `${u.tag}-b%`).order("name_lower")
  return JSON.stringify([user, await q("recommendation_cache", "*"), await q("feedback", "*"), await q("saves", "*"), arts])
}

async function assertBystander(u: U) {
  if (u.bySnap === null) return
  const now = await bystanderState(u)
  if (now !== u.bySnap) throw new Error(`the bystander's rows changed while the scenario ran (a query lost its user_id filter?)\nbefore: ${u.bySnap.slice(0, 600)}\nafter:  ${now.slice(0, 600)}`)
}

/**
 * Delete every user and artist the scenario made, after checking the bystander was left alone. Users first: the
 * cascade clears their rows, then the preview cache rows an engine build wrote, then the RESTRICTed artists.
 * Throws if any delete fails or the bystander changed.
 */
export async function cleanup() {
  const problems: string[] = []
  for (const u of made.splice(0)) {
    await assertBystander(u).catch((e) => problems.push(e.message))
    for (const id of [u.id, u.by]) {
      const { error } = await admin.from("users").delete().eq("id", id)
      if (error) problems.push(`delete user: ${error.message}`)
    }
    // PostgREST answers at most 1000 rows, so read again until none is left (a scenario can make more than that).
    for (let round = 0; round < 20; round++) {
      const { data: arts, error: readErr } = await admin.from("artists").select("id").like("name_lower", `${u.tag}-%`)
      if (readErr) problems.push(`read artists: ${readErr.message}`)
      const ids = (arts ?? []).map((a) => a.id as string)
      if (ids.length === 0) break
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200)
        const { error: tErr } = await admin.from("artist_tracks_cache").delete().in("artist_id", chunk)
        if (tErr) problems.push(`delete artist_tracks_cache: ${tErr.message}`)
        const { error: aErr } = await admin.from("artists").delete().in("id", chunk)
        if (aErr) problems.push(`delete artists: ${aErr.message}`)
      }
      if (problems.length) break
    }
  }
  kit.reset()
  if (problems.length) throw new Error(problems.join("\n"))
}

const at = (n: number | null | undefined, unit: number, base: number) => (n == null ? null : new Date(base + n * unit).toISOString())

/**
 * Make the artists and their recommendation_cache rows. Times are offsets from now. The bystander gets the same
 * rows for the same artists (`mirror`, on unless the scenario is the cron, which rightly touches everyone's), plus
 * `only: "by"` seeds the bystander's rows alone, for artists the user does not have rows for yet. The bystander also has
 * its own: a live artist scored above everything, two live ones created in the future (they would count toward
 * "is the build full"), a seen one with a like and a save, and a saved Feed list.
 */
export async function seedRows(u: U, specs: Spec[], { mirror = true, only }: { mirror?: boolean; only?: "by" } = {}): Promise<void> {
  await assertBystander(u)
  const base = Date.now()
  const artists = specs.map((s) => ({ id: randomUUID(), name: `${u.tag}-${s.key}`, name_lower: `${u.tag}-${s.key}`, genres: ["indie"], popularity: s.pop ?? 30 }))
  const { error: aErr } = await admin.from("artists").insert(artists)
  if (aErr) throw new Error(`seedRows artists: ${aErr.message}`)
  const row = (userId: string, id: string, name: string, key: string, s: Spec, i: number) => {
    const unit = s.minutes ? 60_000 : DAY
    return {
      user_id: userId,
      artist_id: id,
      artist_data: { id, name, genres: ["indie"], imageUrl: s.image ?? null, popularity: s.pop ?? 30, ...(s.bare ? {} : { topTracks: [previewTrack(key)] }) },
      score: s.score ?? 1 - i / 1000,
      why: { sourceArtists: [s.from ?? `${u.tag}-src`], genres: [] },
      source: s.source ?? "check",
      created_at: at(s.created ?? 0, unit, base),
      expires_at: at(s.expires ?? 30, unit, base),
      seen_at: at(s.seen ?? null, unit, base),
      skip_at: at(s.skip ?? null, unit, base),
    }
  }
  specs.forEach((s, i) => (u.ids[s.key] = artists[i].id))
  const rows = specs.map((s, i) => row(u.id, artists[i].id, artists[i].name, s.key, s, i))
  const byRows = specs.map((s, i) => row(u.by, artists[i].id, artists[i].name, s.key, s, i))
  const batches = only === "by" ? [byRows] : [rows, ...(mirror ? [byRows] : [])]
  for (const all of batches) {
    for (let i = 0; i < all.length; i += 500) {
      const { error } = await admin.from("recommendation_cache").insert(all.slice(i, i + 500))
      if (error) throw new Error(`seedRows rows: ${error.message}`)
    }
  }
  if (u.bySnap === null) await seedBystander(u, base)
  u.bySnap = await bystanderState(u)
}

async function seedBystander(u: U, base: number) {
  const mk = (key: string, extra: Record<string, unknown>) => {
    const id = randomUUID()
    const name = `${u.tag}-b${key}`
    return {
      artist: { id, name, name_lower: name, genres: ["indie"], popularity: 30, image_url: "https://img.example.com/by.jpg" },
      row: {
        user_id: u.by, artist_id: id, score: 1, source: "bystander", why: { sourceArtists: [`${u.tag}-bsrc`], genres: [] },
        artist_data: { id, name, genres: ["indie"], imageUrl: "https://img.example.com/by.jpg", popularity: 30, topTracks: [previewTrack(key)] },
        created_at: at(-1, DAY, base), expires_at: at(30, DAY, base), ...extra,
      },
    }
  }
  const parts = [
    mk("Top", { score: 5 }), // live, scored above everything: a queue read with no user filter puts it first
    mk("Fresh1", { created_at: at(60, 60_000, base), score: 4 }), // created an hour from now: counts toward "full" if not filtered
    mk("Fresh2", { created_at: at(60, 60_000, base), score: 3 }),
    mk("Met", { seen_at: at(-1, DAY, base) }), // seen: Stats and History would count it
  ]
  const { error } = await admin.from("artists").insert(parts.map((p) => p.artist))
  if (error) throw new Error(`bystander artists: ${error.message}`)
  const { error: rErr } = await admin.from("recommendation_cache").insert(parts.map((p) => p.row))
  if (rErr) throw new Error(`bystander rows: ${rErr.message}`)
  const met = parts[3].artist.id
  await admin.from("feedback").insert({ user_id: u.by, artist_id: met, signal: "thumbs_up" })
  await admin.from("saves").insert({ user_id: u.by, artist_id: met, artist_name: "met" })
  await admin.from("users").update({ feed_artist_ids: [parts[0].artist.id, parts[1].artist.id] }).eq("id", u.by)
  // A seed of the bystander's whose similar artist is offered by Last.fm: a seed read with no user filter would write it for the user.
  await admin.from("seed_artists").insert({ user_id: u.by, name: `${u.tag}-bseed` })
  kit.lastfm.similars.set(`${u.tag}-bseed`, [{ name: `${u.tag}-bdecoy`, match: 0.99 }])
  kit.lastfm.enrichment.set(`${u.tag}-bdecoy`, { genres: ["indie"], popularity: 99 })
}

/** The bystander's rows were changed on purpose by the scenario: take them as the new baseline. */
export async function resnapBystander(u: U) {
  u.bySnap = await bystanderState(u)
}

/** A scenario that reads every user's artists (the MusicBrainz job): take the bystander out of the line. */
export async function quietBystander(u: U) {
  await admin.from("recommendation_cache").delete().eq("user_id", u.by)
  await admin.from("users").update({ feed_artist_ids: null }).eq("id", u.by)
  const { data } = await admin.from("artists").select("id").like("name_lower", `${u.tag}-b%`)
  for (const a of data ?? []) await admin.from("artists").update({ spotify_id: `quiet-${a.id}` }).eq("id", a.id) // unique, so one each
  await resnapBystander(u)
}

/** Last.fm offers `n` artists `<prefix>0..` for the seed `<tag>-seed`, each with its own popularity, so the scores differ and the order is the same every run. */
export function offer(u: U, prefix: string, n: number) {
  kit.lastfm.similars.set(`${u.tag}-seed`, Array.from({ length: n }, (_, i) => ({ name: `${u.tag}-${prefix}${i}`, match: 1 - i * 0.01 })))
  for (let i = 0; i < n; i++) kit.lastfm.enrichment.set(`${u.tag}-${prefix}${i}`, { genres: ["indie"], popularity: 10 + i })
}

// ── Records ──────────────────────────────────────────────────────────────────

/** A time as a label: "-" for null, "now", "+30d", "-4d", or whole minutes ("-4325m"). Never an absolute time. */
export function label(ts: string | null, t0: number): string {
  if (ts === null) return "-"
  const ms = Date.parse(ts) - t0
  if (Math.abs(ms) < 180_000) return "now"
  const d = ms / DAY
  const near = Math.round(d)
  if (Math.abs(ms - near * DAY) < 180_000) return `${near > 0 ? "+" : ""}${near}d`
  const m = Math.round(ms / 60_000)
  return `${m > 0 ? "+" : ""}${m}m`
}

/**
 * Every recommendation_cache row of the user as { key: "c:<created> e:<expires> s:<seen> k:<skip> sc:<score>
 * src:<source> why:<sources>/<genres> ad:<popularity>/<genres>/t<tracks>[/<colour>]" }.
 */
export async function rowsOf(u: U): Promise<Record<string, string>> {
  const all: Record<string, unknown>[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin.from("recommendation_cache").select("artist_id, created_at, expires_at, seen_at, skip_at, artist_data, score, source, why").eq("user_id", u.id).order("id").range(from, from + 999)
    if (error) throw new Error(error.message)
    all.push(...(data ?? []))
    if ((data ?? []).length < 1000) break
  }
  const out: Record<string, string> = {}
  for (const r of all) {
    const name = (r.artist_data as { name?: string } | null)?.name ?? ""
    const key = name.startsWith(`${u.tag}-`) ? name.slice(u.tag.length + 1) : name
    const t = (v: unknown) => label(v as string | null, u.t0)
    const ad = (r.artist_data ?? {}) as { popularity?: number; genres?: string[]; topTracks?: unknown[]; artist_color?: string }
    const why = (r.why ?? {}) as { sourceArtists?: string[]; genres?: string[] }
    out[key] = (
      `c:${t(r.created_at)} e:${t(r.expires_at)} s:${t(r.seen_at)} k:${t(r.skip_at)} sc:${(r.score as number).toFixed(3)} src:${r.source} ` +
      `why:${(why.sourceArtists ?? []).join("+")}/${(why.genres ?? []).join("+")} ad:${ad.popularity}/${(ad.genres ?? []).join("+")}/t${ad.topTracks?.length ?? 0}${ad.artist_color ? `/${ad.artist_color}` : ""}`
    ).replaceAll(`${u.tag}-`, "")
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true })))
}

/** Row states counted: { "c:now e:+30d s:- k:-": 1100 }, for scenarios with too many rows to list. */
export async function statesOf(u: U): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  for (const state of Object.values(await rowsOf(u))) out[state] = (out[state] ?? 0) + 1
  return out
}

/** The saved Feed list as keys; null when it is null. */
export async function listOf(u: U): Promise<string[] | null> {
  const { data, error } = await admin.from("users").select("feed_artist_ids").eq("id", u.id).single()
  if (error) throw new Error(error.message)
  const byId = new Map<string, string>()
  const { data: arts } = await admin.from("artists").select("id, name").like("name_lower", `${u.tag}-%`)
  for (const a of arts ?? []) byId.set(a.id, (a.name as string).slice(u.tag.length + 1))
  return data.feed_artist_ids === null ? null : (data.feed_artist_ids as string[]).map((id) => byId.get(id) ?? id)
}

/** Replace artist uuids in an answer by their keys and drop the user's name tag, so records carry nothing random. */
export function named<T>(u: U, value: T): T {
  const byId = new Map(Object.entries(u.ids).map(([k, id]) => [id, k]))
  const swapped = JSON.stringify(value, (_k, v) => (typeof v === "string" && byId.has(v) ? byId.get(v) : v))
  return JSON.parse(swapped.replaceAll(`${u.tag}-`, ""))
}

const RECORDED = path.join(__dirname, "recorded")
const sortKeys = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sortKeys(x)])) : v

/**
 * Compare what the code did with what was recorded for `name` in recorded/<file>.json. The recorded
 * results are the behaviour to keep (or to change on purpose, in a pull request that says so). Set
 * FV_RECORD=1 to write a new or changed record, then read the diff.
 */
const used = new Map<string, Set<string>>()

/** After a whole file ran: a record nobody compared against (its test was renamed or removed) fails the run. */
export function assertNoOrphanedRecords() {
  const filtered = (globalThis as { __vitest_worker__?: { config?: { testNamePattern?: unknown } } }).__vitest_worker__?.config?.testNamePattern
  if (filtered) return // a partial run (-t) can't tell
  for (const [file, names] of used) {
    const p = path.join(RECORDED, `${file}.json`)
    const orphans = Object.keys(JSON.parse(fs.readFileSync(p, "utf8"))).filter((n) => !names.has(n))
    if (orphans.length) throw new Error(`recorded/${file}.json has results no check compares against: ${orphans.join("; ")}`)
  }
}

export function recorded(file: string, name: string, actual: unknown): void {
  if (!used.has(file)) used.set(file, new Set())
  used.get(file)!.add(name)
  const p = path.join(RECORDED, `${file}.json`)
  const all: Record<string, unknown> = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : {}
  const now = JSON.parse(JSON.stringify(actual ?? null))
  if (process.env.FV_RECORD === "1") {
    all[name] = now
    fs.mkdirSync(RECORDED, { recursive: true })
    fs.writeFileSync(p, JSON.stringify(sortKeys(all), null, 1) + "\n")
    return
  }
  expect(name in all, `no recorded result for "${name}" (run with FV_RECORD=1)`).toBe(true)
  expect(now).toEqual(all[name])
}
