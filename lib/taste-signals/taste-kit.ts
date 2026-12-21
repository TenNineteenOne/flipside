/**
 * Helpers for taste-signals.check.ts, on top of lib/feed-queue/check-kit.ts: one person's taste signals as rows, the
 * same for the bystander, a Last.fm that offers names through one chosen pool, and a build read back as names.
 *
 * Names: a key "pick one" is the artist `<tag>-pick one`; in a credit each artist is marked with "~", so
 * "~pick one & ~guest" is `<tag>-pick one & <tag>-guest`. "pick two#2" is a second roster record named "pick two".
 * "=Grouper" is that very name: only the curated starting artists need it. Records drop the tag, so they hold nothing random.
 */
import { randomUUID } from "node:crypto"
import { expect, vi } from "vitest"
import { admin, cleanup, kit, newUser, recorded, resnapBystander, seedRows, type U } from "@/lib/feed-queue/check-kit"
import coldStart from "@/data/cold-start-seeds.json"
import { buildRecommendations } from "@/lib/recommendation/engine"
import { FEED_PLAY_THRESHOLD } from "@/lib/recommendation/types"

const DAY = 86_400_000
export const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString()

/** recorded/ next to this file, not the Feed queue's. */
export const rec = (name: string, actual: unknown) => recorded("../../taste-signals/recorded/taste-signals", name, actual)

export const nameOf = (u: U, key: string) => {
  if (key.startsWith("=")) return key.slice(1)
  const k = key.split("#")[0]
  return k.includes("~") ? k.replaceAll("~", `${u.tag}-`) : `${u.tag}-${k}`
}
export const plain = (u: U, name: string) => name.replaceAll(`${u.tag}-`, "")

/** An insert that failed must fail the scenario, not leave it testing nothing. */
export async function put(table: string, rows: object[]) {
  if (rows.length === 0) return
  const { error } = await admin.from(table).insert(rows)
  if (error) throw new Error(`put ${table}: ${error.message}`)
}
export async function setUser(id: string, fields: object) {
  const { error } = await admin.from("users").update(fields).eq("id", id)
  if (error) throw new Error(`setUser: ${error.message}`)
}

// ── Taste, as rows ───────────────────────────────────────────────────────────

export interface Favourite { key: string; score: number; plays: number; genres?: string[] }
export interface Taste {
  picks?: string[]
  /** Feedback dated 100 days ago: only a queue row's seen_at (`met`) makes a pass recent. */
  likes?: string[]
  passes?: string[]
  saves?: string[]
  dismissed?: string[]
  /** Queue rows seen this many days ago. */
  met?: Record<string, number>
  /** Listened rows of an artist record; `as` = the name the history source used, when it differs. */
  plays?: Record<string, number | { plays: number; as: string }>
  /** Listened rows with a name only. */
  namePlays?: Record<string, number>
  lastfm?: Favourite[]
  statsfm?: Favourite[]
  genres?: string[]
}

const feedbackAt = ago(100)

/** Make the artist records these keys still lack, all in one insert. "x#2" is more popular, so the resolver lands on it, not on "x". */
export async function roster(u: U, keys: string[], extra: Record<string, object> = {}) {
  const missing = [...new Set(keys)].filter((k) => !u.ids[k])
  const rows = missing.map((k) => {
    const name = nameOf(u, k)
    return { id: randomUUID(), name, name_lower: name.toLowerCase(), genres: ["indie"], popularity: k.includes("#") ? 40 : 30, ...extra[k] }
  })
  await put("artists", rows)
  missing.forEach((k, i) => (u.ids[k] = rows[i].id))
}

export async function giveTaste(u: U, userId: string, t: Taste) {
  const verdicts = [...(t.likes ?? []), ...(t.passes ?? [])]
  await roster(u, [...(t.picks ?? []), ...verdicts, ...(t.saves ?? []), ...(t.dismissed ?? []), ...Object.keys(t.met ?? {}), ...Object.keys(t.plays ?? {})])
  const id = (k: string) => u.ids[k]
  const queueRow = (k: string, seen: string, skip: string | null) => ({
    user_id: userId, artist_id: id(k), score: 0.5, source: "seeded", why: { sourceArtists: [], genres: [] },
    artist_data: { id: id(k), name: nameOf(u, k), genres: ["indie"], imageUrl: null, popularity: 30 },
    created_at: ago(120), expires_at: ago(90), seen_at: seen, skip_at: skip,
  })
  const liked = (list?: Favourite[]) => list && { at: ago(0), count: list.length, liked: list.map((f) => ({ name: nameOf(u, f.key), plays: f.plays, score: f.score, genres: f.genres ?? [] })) }
  await Promise.all([
    put("seed_artists", (t.picks ?? []).map((k) => ({ user_id: userId, artist_id: id(k), name: nameOf(u, k) }))),
    put("feedback", verdicts.map((k) => ({ user_id: userId, artist_id: id(k), signal: t.likes?.includes(k) ? "thumbs_up" : "thumbs_down", created_at: feedbackAt }))),
    put("saves", (t.saves ?? []).map((k) => ({ user_id: userId, artist_id: id(k), artist_name: nameOf(u, k) }))),
    put("recommendation_cache", [...(t.dismissed ?? []).map((k) => queueRow(k, ago(60), ago(60))), ...Object.entries(t.met ?? {}).map(([k, d]) => queueRow(k, ago(d), null))]),
    put("listened_artists", [
      ...Object.entries(t.plays ?? {}).map(([k, p]) => ({ user_id: userId, artist_id: id(k), source: "lastfm", play_count: typeof p === "number" ? p : p.plays, lastfm_artist_name: typeof p === "number" ? null : nameOf(u, p.as) })),
      ...Object.entries(t.namePlays ?? {}).map(([k, p]) => ({ user_id: userId, artist_id: null, source: "lastfm", play_count: p, lastfm_artist_name: nameOf(u, k) })),
    ]),
    setUser(userId, { ...(t.genres ? { selected_genres: t.genres } : {}), ...(t.lastfm ? { lastfm_taste: liked(t.lastfm) } : {}), ...(t.statsfm ? { statsfm_taste: liked(t.statsfm) } : {}) }),
  ])
}

/** One artist per signal that only the bystander has. Offered to the user in every scenario: all must show. */
export const BY = ["by pick", "by like", "by save", "by pass", "by dismissed", "by met", "by played", "by favourite"]
export const STRANGERS = ["str a", "str b", "str c", "str d", "str e"]

/**
 * A user with taste `t` and a bystander with one of every signal. The user also has one waiting card ("waiting"), which
 * every build must leave alone. The user picked "seed": the artist whose similar list `offerSimilar` fills.
 */
export async function world(t: Taste = {}, fields: Record<string, unknown> = {}): Promise<U> {
  const u = await newUser(fields)
  await seedRows(u, [{ key: "waiting", created: -1 }])
  await roster(u, [...BY, ...STRANGERS])
  await giveTaste(u, u.by, {
    picks: ["by pick"], likes: ["by like"], saves: ["by save"], passes: ["by pass"], dismissed: ["by dismissed"], met: { "by met": 1, "by pass": 1 },
    plays: { "by played": 50 }, lastfm: [{ key: "by favourite", score: 9, plays: 900, genres: ["bebop"] }], genres: ["bebop"],
  })
  await giveTaste(u, u.id, t)
  // the bystander's pass resembles a stranger: a pass read for the wrong user would cut that stranger's score
  kit.lastfm.similars.set(nameOf(u, "by pass"), [{ name: nameOf(u, "str a"), match: 0.9 }])
  await resnapBystander(u)
  return u
}

// ── The curated starting artists ─────────────────────────────────────────────

export const CURATED = coldStart.seeds.map((s) => `=${s.name}`)

/** The five a build draws while Math.random is fixed. */
export async function curatedFive(): Promise<string[]> {
  await build(await world())
  const five = [...new Set(kit.lastfm.calls.similar)].slice(0, 5).map((n) => `=${n}`)
  await cleanup()
  return five
}

/** Their records have real names, so cleanup() doesn't know them. Call it after cleanup(). */
export async function dropCurated() {
  const { data, error } = await admin.from("artists").select("id").in("name_lower", coldStart.seeds.map((s) => s.name.toLowerCase()))
  const ids = (data ?? []).map((a) => a.id as string)
  const tracks = ids.length ? await admin.from("artist_tracks_cache").delete().in("artist_id", ids) : null
  const artists = ids.length ? await admin.from("artists").delete().in("id", ids) : null
  const failed = error ?? tracks?.error ?? artists?.error
  if (failed) throw new Error(`dropCurated: ${failed.message}`)
}

// ── What Last.fm offers, per pool ────────────────────────────────────────────

/** Names the build finds on the similar list of the starting artist `from`. */
export function offerSimilar(u: U, keys: string[], from = "seed") {
  kit.lastfm.similars.set(nameOf(u, from), keys.map((k, i) => ({ name: nameOf(u, k), match: 1 - i / 1000 })))
}

/**
 * Tag lookups by pool: the user's own genres (`own`, these start the build), the neighbouring genres, and the far pool,
 * told apart by its limits (40 and 30 against the default 20). A far lookup of 40 is read from place 11 to 16, one of 30
 * with under 10 names whole, so `far` is dealt out in sixes, then eights: each name once, whatever tags were drawn.
 * `asked` lists every lookup.
 */
export function offerTags(u: U, o: { own?: Record<string, string[]>; neighbouring?: string[]; far?: string[] }) {
  const asked: string[] = []
  const far = [...(o.far ?? [])]
  kit.lastfm.tags = (tag, limit) => {
    asked.push(`${tag} ${limit}`)
    const names = (keys: string[]) => keys.map((k) => nameOf(u, k))
    if (limit === 40) return [...Array<string>(10).fill("never read"), ...names(far.splice(0, 6))]
    if (limit === 30) return names(far.splice(0, 8))
    if (o.own?.[tag]) return names(o.own[tag])
    return names(o.neighbouring ?? []) // every run of a build asks again
  }
  return asked
}

export type Pool = "similar" | "background" | "neighbouring" | "far"
/** The `source` a pool's cards carry; the first two follow the run's own. */
export const sourceOf = (pool: Pool, run = "multi_source") => ({ similar: run, background: `${run}_secondary`, neighbouring: "adjacent_bleed", far: "far_pool" })[pool]

/**
 * Offer `offered` through one pool, next to `base`, which is always on the similar list of `from`. The last 36 names of that
 * list are looked up first, the rest after the response ("background"): names Last.fm doesn't know push them out of the 36.
 */
export function offerVia(u: U, pool: Pool, offered: string[], base: string[], { from = ["seed"], own = {} }: { from?: string[]; own?: Record<string, string[]> } = {}) {
  const unknown = Array.from({ length: 36 - base.length }, (_, i) => `unknown ${i}`)
  for (const k of unknown) kit.lastfm.enrichment.set(nameOf(u, k), null)
  for (const f of from) offerSimilar(u, pool === "background" ? [...offered, ...unknown, ...base] : [...base, ...(pool === "similar" ? offered : [])], f)
  offerTags(u, { own, neighbouring: pool === "neighbouring" ? offered : [], far: pool === "far" ? offered : [] })
}

// ── A build, read back ───────────────────────────────────────────────────────

/** Reads of taste signals so far, as { "what": n }. Not the writer's own read, nor the artist lookups. */
export function tasteReads(): Record<string, number> {
  const out: Record<string, number> = {}
  for (const r of kit.requests) {
    if (r.method !== "GET") continue
    const what =
      r.table === "artists" ? (/[?&]id=in\./.test(r.query) && /select=[^&]*\bname\b/.test(r.query) ? "artist names" : null)
      : r.table === "recommendation_cache" ? (r.query.includes("select=id,artist_id") ? (r.query.includes("skip_at") ? "dismissed" : "met") : null)
      : r.table === "listened_artists" ? (r.query.includes("genres") ? "listened genres" : "listened")
      : ["feedback", "saves", "seed_artists", "users"].includes(r.table) ? r.table : null
    if (what) out[what] = (out[what] ?? 0) + 1
  }
  return Object.fromEntries(Object.entries({ ...out, total: Object.values(out).reduce((a, b) => a + b, 0) }).sort(([a], [b]) => a.localeCompare(b)))
}

export interface Card { name: string; artistId: string; score: number; source: string; why: { sourceArtists: string[]; outsideUsual?: string; played?: true } }

/** The cards a build wrote for the user, by name: not the ones the scenario put there. */
export async function cards(u: U): Promise<Card[]> {
  const { data, error } = await admin.from("recommendation_cache").select("artist_id, artist_data, score, source, why").eq("user_id", u.id).not("source", "in", "(check,seeded)")
  if (error) throw new Error(`cards: ${error.message}`)
  return data
    .map((r) => ({ name: plain(u, (r.artist_data as { name: string }).name), artistId: r.artist_id as string, score: r.score as number, source: r.source as string, why: r.why as Card["why"] }))
    .sort((a, b) => (a.name < b.name ? -1 : 1))
}

/** Both halves of one build, straight through the engine's front door, and what it asked for on the way. */
export async function build(u: U) {
  kit.clearCounts()
  const asked = vi.spyOn(kit.itunes, "has") // the fake iTunes looks a name up here: one call per preview lookup
  const result = await buildRecommendations({ userId: u.id, playThreshold: FEED_PLAY_THRESHOLD, popularityCurve: 0.95 })
  await result.finish()
  const previews = [...new Set(asked.mock.calls.map(([n]) => plain(u, n)))].sort()
  asked.mockRestore()
  // A build reads taste, it never writes it.
  expect(kit.requests.filter((r) => r.method !== "GET" && !["artists", "artist_tracks_cache", "recommendation_cache"].includes(r.table))).toEqual([])
  return { softened: result.softenedFilters ?? null, cards: await cards(u), previews, reads: tasteReads() }
}

/** Which of `offered` the build showed (with the pool each came from), which it hid, and which it dropped before even looking them up. */
export async function verdict(u: U, offered: string[]) {
  const { cards: got, previews, softened } = await build(u)
  const lookups = kit.requests.filter((r) => r.table === "artists" && r.query.includes("name_lower=in.")).map((r) => r.query.replaceAll("+", " ")).join("\n")
  const names = offered.map((k) => plain(u, nameOf(u, k)))
  const shown = new Map(got.map((c) => [c.name, c]))
  return {
    softened,
    shown: Object.fromEntries(names.filter((n) => shown.has(n)).sort().map((n) => [n, shown.get(n)!.source])),
    hidden: names.filter((n) => !shown.has(n)).sort(),
    neverLookedUp: offered.filter((k) => !["(", ",", '"'].some((a) => [")", ",", '"'].some((z) => lookups.includes(a + nameOf(u, k).toLowerCase() + z)))).map((k) => plain(u, nameOf(u, k))).sort(),
    hiddenButPreviewed: names.filter((n) => !shown.has(n) && previews.includes(n)),
    others: got.filter((c) => !names.includes(c.name)).map((c) => c.name),
    byName: Object.fromEntries(got.map((c) => [c.name, c])) as Record<string, Card>,
  }
}
