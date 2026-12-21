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

export interface Match { table: string; method?: string; has?: string }
export interface Req { method: string; table: string; query: string }
const matches = (m: Match, r: Req) =>
  m.table === r.table && (!m.method || m.method === r.method) && (!m.has || r.query.includes(m.has))

async function dbFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  const u = new URL(href)
  const req: Req = {
    method: (init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase(),
    table: u.pathname.split("/rest/v1/")[1] ?? u.pathname,
    query: decodeURIComponent(u.search),
  }
  for (const h of kit.hooks) {
    if (h.done || !matches(h.match, req)) continue
    h.done = true
    await h.run()
  }
  kit.requests.push(req)
  if (kit.fails.some((m) => matches(m, req))) {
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
  hooks: [] as { match: Match; run: () => Promise<unknown>; done: boolean }[],
  lastfm: createFakeLastfm(),
  /** artist name -> iTunes answer; null = the lookup failed; default: one playable preview. */
  itunes,
  itunesAnswer: async (name: string): Promise<Track[] | null> => (itunes.has(name) ? itunes.get(name)! : [previewTrack(name)]),
  /** Run `fn` once, just before the next database request that matches is sent. */
  before(match: Match, fn: () => Promise<unknown>) {
    kit.hooks.push({ match, run: fn, done: false })
  },
  /** Every request that matches fails with a 500 until `reset()`. */
  failing(match: Match) {
    kit.fails.push(match)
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
    kit.lastfm.reset()
    itunes.clear()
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

type Handler = (req: Request, ...rest: never[]) => Promise<Response>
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
export type { Handler }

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
  /** Minutes instead of days for the three times above (races and just-inside edges). */
  minutes?: boolean
}

export interface U {
  id: string
  tag: string
  /** key -> artist uuid, for every artist this scenario made. */
  ids: Record<string, string>
  t0: number
}

const made: U[] = []

export async function newUser(fields: Record<string, unknown> = {}): Promise<U> {
  const id = randomUUID()
  const tag = `q${id.slice(0, 8)}`
  const { error } = await admin.from("users").insert({ id, onboarding_completed_at: new Date().toISOString(), ...fields })
  if (error) throw new Error(`newUser: ${error.message}`)
  const u: U = { id, tag, ids: {}, t0: Date.now() }
  made.push(u)
  kit.userId = id
  return u
}

/** Delete every user and artist the scenario made. Users first: the cascade clears their rows, and artists are RESTRICTed. */
export async function cleanup() {
  for (const u of made.splice(0)) {
    await admin.from("users").delete().eq("id", u.id)
    await admin.from("artists").delete().like("name_lower", `${u.tag}-%`)
  }
  kit.reset()
}

const at = (n: number | null | undefined, unit: number, base: number) => (n == null ? null : new Date(base + n * unit).toISOString())

/** Make the artists and their recommendation_cache rows. Times are offsets from now. */
export async function seedRows(u: U, specs: Spec[]): Promise<void> {
  const base = Date.now()
  const artists = specs.map((s) => ({ id: randomUUID(), name: `${u.tag}-${s.key}`, name_lower: `${u.tag}-${s.key}`, genres: ["indie"], popularity: s.pop ?? 30 }))
  const { error: aErr } = await admin.from("artists").insert(artists)
  if (aErr) throw new Error(`seedRows artists: ${aErr.message}`)
  const rows = specs.map((s, i) => {
    const unit = s.minutes ? 60_000 : DAY
    u.ids[s.key] = artists[i].id
    return {
      user_id: u.id,
      artist_id: artists[i].id,
      artist_data: { id: artists[i].id, name: artists[i].name, genres: ["indie"], imageUrl: s.image ?? null, popularity: s.pop ?? 30, ...(s.bare ? {} : { topTracks: [previewTrack(s.key)] }) },
      score: s.score ?? 1 - i / 1000,
      why: { sourceArtists: [`${u.tag}-src`], genres: [] },
      source: "check",
      created_at: at(s.created ?? 0, unit, base),
      expires_at: at(s.expires ?? 30, unit, base),
      seen_at: at(s.seen ?? null, unit, base),
      skip_at: at(s.skip ?? null, unit, base),
    }
  })
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await admin.from("recommendation_cache").insert(rows.slice(i, i + 500))
    if (error) throw new Error(`seedRows rows: ${error.message}`)
  }
}

// ── Records ──────────────────────────────────────────────────────────────────

/** A time as a label: null, "now", "+30d", "-4d", or days to two places. Never an absolute time. */
export function label(ts: string | null, t0: number): string {
  if (ts === null) return "-"
  const ms = Date.parse(ts) - t0
  if (Math.abs(ms) < 180_000) return "now"
  const d = ms / DAY
  const near = Math.round(d)
  if (Math.abs(ms - near * DAY) < 180_000) return `${near > 0 ? "+" : ""}${near}d`
  const m = ms / 60_000
  if (Math.abs(m - Math.round(m)) < 3) return `${m > 0 ? "+" : ""}${Math.round(m)}m`
  return `${d > 0 ? "+" : ""}${d.toFixed(2)}d`
}

/** Every recommendation_cache row of the user as { key: "c:<created> e:<expires> s:<seen> k:<skip>" }. */
export async function rowsOf(u: U): Promise<Record<string, string>> {
  const all: Record<string, unknown>[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin.from("recommendation_cache").select("artist_id, created_at, expires_at, seen_at, skip_at, artist_data").eq("user_id", u.id).order("id").range(from, from + 999)
    if (error) throw new Error(error.message)
    all.push(...(data ?? []))
    if ((data ?? []).length < 1000) break
  }
  const out: Record<string, string> = {}
  for (const r of all) {
    const name = (r.artist_data as { name?: string } | null)?.name ?? ""
    const key = name.startsWith(`${u.tag}-`) ? name.slice(u.tag.length + 1) : name
    const t = (v: unknown) => label(v as string | null, u.t0)
    out[key] = `c:${t(r.created_at)} e:${t(r.expires_at)} s:${t(r.seen_at)} k:${t(r.skip_at)}`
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
export function recorded(file: string, name: string, actual: unknown): void {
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
