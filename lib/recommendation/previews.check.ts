/**
 * Where a card's previews come from and what is remembered about them TODAY, on the real schema (#288, step P-1):
 * the Feed never shows a card without a playable track; for each answer of iTunes and Deezer, the row stored in
 * artist_tracks_cache and who was asked; and how old rows are used. The net under renaming and moving that code (P-3),
 * so it goes in through the Feed, the generate route and the nightly job, never through a function that will move.
 *
 * It records what is there, right or wrong. P2: a stored iTunes link is used forever, nothing refreshes it. P3: a stored
 * list without a playable track counts as "known", so its artist is dropped by every build and never asked about again.
 * P6: the nightly job skips an artist whose "none" row expired; a build asks again. P7: when the table can't be read, a
 * build looks everyone up, a Feed that needs it throws, and the nightly job skips the page. P8: "Deezer didn't answer"
 * counts as failed in the nightly job's log, but not as an outage in a build. P10: only the nightly job checks the artist's
 * name before it writes (an extra read of `artists`). P1 (the tracks route) goes with that route; P4 and P5 (accents, the
 * breakers) are in lib/music-provider/*.test.ts; P9 (the play route) in its own test.
 */
import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { admin, call, cleanup, countingClient, kit, named, newUser, offer, previewTrack, recorded, seedRows, type U } from "@/lib/feed-queue/check-kit"
import { FeedQueue } from "@/lib/feed-queue"
import { POST as generate } from "@/app/api/recommendations/generate/route"
import { forgetUnansweredPreviews, searchPreviews } from "@/lib/music-provider/previews"
import type { Track } from "@/lib/music-provider/types"
import { warmPreviews } from "./preview-warm"

/** recorded/ next to this file, not the Feed queue's. */
const rec = (name: string, actual: unknown) => recorded("../../recommendation/recorded/previews", name, actual)

beforeEach(() => {
  forgetUnansweredPreviews() // names nobody could answer for are remembered for 10 minutes
  vi.spyOn(Math, "random").mockReturnValue(0.5) // fixed, so the candidate order is the same every run
})
afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

const HOUR = 3_600_000
const silent = (seed: string): Track => ({ ...previewTrack(seed), previewUrl: null })
const blank = (seed: string): Track => ({ ...previewTrack(seed), previewUrl: "" })
const deezer = (seed: string): Track => ({ ...previewTrack(seed), id: `dz-${seed}`, previewUrl: `/api/preview/deezer/${seed}`, source: "deezer" })
const urls = (tracks: { previewUrl: string | null }[] | null | undefined) => (tracks ?? []).map((t) => t.previewUrl)

/** Rows of artist_tracks_cache, written `hours` ago. */
async function store(rows: { id: string; tracks: Track[]; hours: number }[]) {
  const { error } = await admin.from("artist_tracks_cache").insert(rows.map((r) => ({
    artist_id: r.id, tracks: r.tracks, source: r.tracks[0]?.source ?? "none", fetched_at: new Date(Date.now() - r.hours * HOUR).toISOString(),
  })))
  if (error) throw new Error(`store: ${error.message}`)
}

/** Every stored row of this scenario's artists: { name: "<source> <age> <preview links>" }. */
async function stored(u: U): Promise<Record<string, string>> {
  const { data: arts, error } = await admin.from("artists").select("id, name").like("name_lower", `${u.tag}-n%`)
  if (error) throw new Error(error.message)
  const { data: rows, error: rowsErr } = await admin.from("artist_tracks_cache").select("artist_id, tracks, source, fetched_at").in("artist_id", arts!.map((a) => a.id))
  if (rowsErr) throw new Error(rowsErr.message)
  const nameOf = new Map(arts!.map((a) => [a.id as string, a.name as string]))
  return Object.fromEntries(rows!.map((r) => {
    const hours = Math.round((Date.now() - Date.parse(r.fetched_at)) / HOUR)
    return [nameOf.get(r.artist_id)!, `${r.source}, ${hours === 0 ? "now" : `${hours} h ago`}, ${JSON.stringify(urls(r.tracks))}`]
  }))
}

/** How often each source was asked about each artist: { name: "itunes, deezer" }. */
function asked(u: U): Record<string, string> {
  const out: Record<string, string[]> = {}
  for (const a of kit.asked) {
    const [source, name] = [a.slice(0, a.indexOf(" ")), a.slice(a.indexOf(" ") + 1)]
    if (name.startsWith(u.tag)) (out[name] ??= []).push(source)
  }
  kit.asked = []
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.join(", ")]))
}

/** What the Feed shows, by name, with the preview links. A card without one must never get this far. */
async function feed(u: U) {
  const { cards } = await new FeedQueue(countingClient(), u.id).load()
  for (const c of cards) expect(c.topTracks.some((t) => t.previewUrl), `${c.name} has a playable track`).toBe(true)
  return Object.fromEntries(cards.map((c) => [c.name, urls(c.topTracks)]))
}

describe("the Feed shows no card without a playable track", () => {
  const rows = ["baked", "mixed", "bakedSilent", "bakedBlank", "bakedSilentGoodRow", "bareGoodRow", "bareMixedRow", "bareEmptyRow", "bareSilentRow", "bareBlankRow", "bareNoRow"]
  async function world() {
    const u = await newUser()
    await seedRows(u, rows.map((key) => ({ key, bare: key.startsWith("bare") })))
    const bake = async (key: string, topTracks: Track[]) => {
      const { data } = await admin.from("recommendation_cache").select("artist_data").eq("user_id", u.id).eq("artist_id", u.ids[key]).single()
      const { error } = await admin.from("recommendation_cache").update({ artist_data: { ...data!.artist_data, topTracks } }).eq("user_id", u.id).eq("artist_id", u.ids[key])
      if (error) throw new Error(error.message)
    }
    await bake("mixed", [silent("a"), previewTrack("b"), blank("c")])
    await bake("bakedSilent", [silent("a"), silent("b")])
    await bake("bakedBlank", [blank("a")])
    await bake("bakedSilentGoodRow", [silent("a")])
    await store([
      { id: u.ids.bakedSilentGoodRow, tracks: [previewTrack("row")], hours: 1 },
      { id: u.ids.bareGoodRow, tracks: [previewTrack("row")], hours: 24 * 30 }, // any age will do for showing
      { id: u.ids.bareMixedRow, tracks: [silent("a"), previewTrack("row")], hours: 1 },
      { id: u.ids.bareEmptyRow, tracks: [], hours: 1 },
      { id: u.ids.bareSilentRow, tracks: [silent("a")], hours: 1 },
      { id: u.ids.bareBlankRow, tracks: [blank("a")], hours: 1 },
    ])
    return u
  }

  it("new artists joining the list, and artists already on it", async () => {
    const u = await world()
    const joining = await feed(u)
    // Now every one of them is on the saved list, as if its previews had been lost since.
    await admin.from("users").update({ feed_artist_ids: rows.map((k) => u.ids[k]) }).eq("id", u.id)
    kit.clearCounts()
    const listed = await feed(u)
    expect(Object.keys(joining)).toHaveLength(4)
    rec("feed: cards", named(u, { joining, listed, cacheReads: kit.counts("artist_tracks_cache"), asked: kit.asked }))
  })

  it("P7: the table can't be read: cards with their own previews still show, and a Feed with none throws", async () => {
    const u = await world()
    kit.failing({ table: "artist_tracks_cache", method: "GET" })
    const some = await feed(u)
    await admin.from("recommendation_cache").delete().eq("user_id", u.id).in("artist_id", [u.ids.baked, u.ids.mixed])
    rec("feed: the cache read fails", named(u, { some, none: await feed(u).catch((e: Error) => `throws: ${e.message}`) }))
  })
})

/** What iTunes and Deezer say about n0, n1, ... The other candidates have one iTunes preview each. */
const ANSWERS: [what: string, itunes: Track[] | null, deezer: Track[] | null][] = [
  ["iTunes has it", [previewTrack("a"), previewTrack("b")], null],
  ["iTunes has it, one track without a preview", [silent("a"), previewTrack("b"), blank("c")], null],
  ["only Deezer has it", [], [deezer("a")]],
  ["iTunes only has tracks without a preview, Deezer has it", [silent("a")], [silent("b"), deezer("a")]],
  ["iTunes is down, Deezer has it", null, [deezer("a")]],
  ["neither has it", [], []],
  ["neither has it with a preview", [silent("a")], [silent("b")]],
  ["iTunes has nothing, Deezer is down", [], null],
  ["iTunes is down, Deezer has nothing", null, []],
  ["both are down", null, null],
  ["iTunes is down, Deezer only has tracks without a preview", null, [silent("a")]],
]
function answers(u: U) {
  ANSWERS.forEach(([, it, dz], i) => {
    kit.itunes.set(`${u.tag}-n${i}`, it)
    kit.deezer.set(`${u.tag}-n${i}`, dz)
  })
}
/** `{ n3: x }` -> `{ "n3 only Deezer has it": x }`, for the artists above. */
const spelled = (u: U, r: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(named(u, r)).map(([k, v]) => [ANSWERS[Number(k.slice(1))] ? `${k} ${ANSWERS[Number(k.slice(1))][0]}` : k, v]))

async function build(u: U) {
  await admin.from("users").update({ last_generated_at: null }).eq("id", u.id)
  kit.clearCounts()
  const answer = await call(generate, "POST", "/api/recommendations/generate")
  await kit.runBackground()
  expect(answer.status, JSON.stringify(answer.body)).toBe(200)
  return kit.counts("artist_tracks_cache")
}
/** The nightly job looks at every artist made in the last 14 days, whoever's: in a year from now, those are only this scenario's (`roster`). */
const AHEAD = 365 * 24 * HOUR
const inAYear = () => Date.now() + AHEAD
const nightly = () => warmPreviews(countingClient(), { search: (name) => searchPreviews(name, 5), deadline: inAYear() + 20_000, now: inAYear, paceMs: 0 })

/** Artist records n0..n<count-1>, newest first, that no build has met. */
async function roster(u: U, count: number) {
  const rows = Array.from({ length: count }, (_, i) => ({
    id: randomUUID(), name: `${u.tag}-n${i}`, name_lower: `${u.tag}-n${i}`, genres: ["indie"], popularity: 10 + i, created_at: new Date(inAYear() - i * 1000).toISOString(),
  }))
  const { error } = await admin.from("artists").insert(rows)
  if (error) throw new Error(`roster: ${error.message}`)
  return rows.map((r) => r.id)
}

describe("each answer of the two sources", () => {
  it("in a build: what is stored, who is asked, what the Feed gets; then the same again in the next build", async () => {
    const u = await newUser()
    await admin.from("seed_artists").insert({ user_id: u.id, name: `${u.tag}-seed` })
    offer(u, "n", ANSWERS.length + 8)
    answers(u)
    const first = { requests: await build(u), asked: spelled(u, asked(u)), stored: spelled(u, await stored(u)), feed: spelled(u, await feed(u)) }
    await admin.from("recommendation_cache").delete().eq("user_id", u.id) // so all of them are candidates again
    // A miss of both, a hit: known. No answer from Deezer: not asked again for 10 minutes. iTunes down: asked again.
    const second = { requests: await build(u), asked: spelled(u, asked(u)) }
    rec("build: answers", { first, second })
  })

  it("in the nightly job: what is stored, who is asked, how it is counted (P8: no answer from Deezer is a failure)", async () => {
    const u = await newUser()
    await roster(u, ANSWERS.length + 1)
    answers(u)
    kit.clearCounts()
    const counted = await nightly()
    const first = { counted, requests: kit.counts("artists", "artist_tracks_cache"), asked: spelled(u, asked(u)), stored: spelled(u, await stored(u)) }
    await nightly()
    rec("nightly: answers", { first, second: { asked: spelled(u, asked(u)) } })
  })

  it("when every artist gets the same bad answer: a build's reply, and where the nightly job gives up", async () => {
    const out: Record<string, unknown> = {}
    for (const [what, it, dz] of [["neither has any", [], []], ["Deezer is down, iTunes has none", [], null], ["both are down", null, null]] as const) {
      const u = await newUser()
      const all = (n: number) => { for (let i = 0; i < n; i++) { kit.itunes.set(`${u.tag}-n${i}`, it && [...it]); kit.deezer.set(`${u.tag}-n${i}`, dz && [...dz]) } }
      await admin.from("seed_artists").insert({ user_id: u.id, name: `${u.tag}-seed` })
      offer(u, "n", 8)
      all(8)
      const { status, body } = await call(generate, "POST", "/api/recommendations/generate")
      await kit.runBackground()
      const inBuild = { status, body, asked: named(u, asked(u)), stored: named(u, await stored(u)) }
      forgetUnansweredPreviews()
      await admin.from("artists").delete().like("name_lower", `${u.tag}-n%`)
      await roster(u, 8)
      out[what] = { inBuild, nightly: { counted: await nightly(), asked: named(u, asked(u)) } }
      await cleanup()
    }
    rec("the same bad answer for everyone", out)
  })
})

describe("rows stored earlier", () => {
  const ROWS: [what: string, tracks: Track[], hours: number][] = [
    ["found 30 days ago", [previewTrack("old")], 24 * 30],
    ["found 30 days ago, one track without a preview", [silent("a"), previewTrack("old")], 24 * 30],
    ["found on Deezer 30 days ago", [deezer("old")], 24 * 30],
    ["none, 23 h ago", [], 23],
    ["none, 25 h ago", [], 25],
    ["P3: only tracks without a preview", [silent("a"), blank("b")], 24 * 30],
  ]
  const spell = (u: U, r: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(named(u, r)).map(([k, v]) => [ROWS[Number(k.slice(1))] ? `${k} ${ROWS[Number(k.slice(1))][0]}` : k, v]))
  /** The artists of ROWS and a few without a row; iTunes would find something new for every one of them. */
  async function world() {
    const u = await newUser()
    const ids = await roster(u, ROWS.length + 6)
    await store(ROWS.map(([, tracks, hours], i) => ({ id: ids[i], tracks, hours })))
    await admin.from("seed_artists").insert({ user_id: u.id, name: `${u.tag}-seed` })
    offer(u, "n", ROWS.length + 6)
    return u
  }

  it("a build: only the expired 'none' is asked about again", async () => {
    const u = await world()
    rec("build: stored rows", { requests: await build(u), asked: spell(u, asked(u)), stored: spell(u, await stored(u)), feed: spell(u, await feed(u)) })
  })

  it("the nightly job: no artist with a row is asked about, not even the expired 'none' (P6)", async () => {
    const u = await world()
    const counted = await nightly()
    rec("nightly: stored rows", { counted, asked: spell(u, asked(u)), stored: spell(u, await stored(u)) })
  })

  it("P7: the table can't be read: a build asks about everyone, the nightly job about no one", async () => {
    const u = await world()
    kit.failing({ table: "artist_tracks_cache", method: "GET" })
    const requests = await build(u)
    const inBuild = { requests, asked: spell(u, asked(u)), stored: spell(u, await stored(u)) }
    const night = { counted: await nightly(), asked: spell(u, asked(u)) }
    rec("the cache read fails", { inBuild, night })
  })
})

it("the records are all here", () => {
  expect(fs.readdirSync(path.join(__dirname, "recorded"))).toEqual(["previews.json"])
})
