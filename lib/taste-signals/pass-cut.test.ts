import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createFakeSupabase } from "@/lib/recommendation/__fixtures__/fake-supabase"
import type { FakeLastfm } from "@/lib/recommendation/__fixtures__/fake-lastfm"

vi.mock("@/lib/lastfm", async () => ({
  lastfm: (await import("@/lib/recommendation/__fixtures__/fake-lastfm")).createFakeLastfm(),
}))

import { lastfm } from "@/lib/lastfm"
import { preloadExclusionRows } from "./gate"
import { cutFor, loadPassCut, withCut, withoutCut } from "./pass-cut"

const lf = lastfm as FakeLastfm
const NOW = new Date("2026-12-20T12:00:00Z")
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString()

/** One verdict per entry: [artist, signal, days ago, its similar artists]. A save is a verdict without a feedback row. */
function load(verdicts: [string, "thumbs_down" | "thumbs_up" | "saved", number, string[]][], fail = {}) {
  for (const [name, , , similar] of verdicts) lf.similars.set(name, similar.map((n) => ({ name: n, match: 1 })))
  const { client } = createFakeSupabase({
    artists: verdicts.map(([name]) => ({ id: name, name })),
    // created_at is the first verdict ever: it must not decide the age.
    saves: verdicts.filter(([, signal]) => signal === "saved").map(([name]) => ({ id: name, user_id: "u1", artist_id: name })),
    feedback: verdicts.filter(([, signal]) => signal !== "saved").map(([name, signal]) => ({ id: name, user_id: "u1", artist_id: name, signal, deleted_at: null, created_at: daysAgo(400) })),
    recommendation_cache: verdicts.map(([name, , days]) => ({ id: name, user_id: "u1", artist_id: name, seen_at: daysAgo(days) })),
  }, { fail })
  return loadPassCut(client, "u1", preloadExclusionRows(client, "u1", NOW), NOW)
}

beforeEach(() => lf.reset())
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

describe("loadPassCut", () => {
  it("cuts 30%, 50%, then 65% at most, by how many passed artists someone resembles", async () => {
    const cut = await load([
      ["A", "thumbs_down", 1, ["One", "Two", "Three", "Four"]],
      ["B", "thumbs_down", 1, ["Two", "Three", "Four"]],
      ["C", "thumbs_down", 1, ["Three", "Four"]],
      ["D", "thumbs_down", 1, ["Four"]],
    ])
    expect(["Other", "One", "Two", "Three", "Four"].map(cut)).toEqual([0, 0.3, 0.5, 0.65, 0.65])
  })

  it("counts a pass half after 30 days and not at all after 90", async () => {
    const cut = await load([
      ["A", "thumbs_down", 29, ["Recent"]],
      ["B", "thumbs_down", 31, ["Faded"]],
      ["C", "thumbs_down", 91, ["Gone"]],
    ])
    expect(["Recent", "Faded", "Gone"].map(cut)).toEqual([0.3, 0.15, 0])
  })

  it("halves the cut for an artist who is also similar to a liked one", async () => {
    const cut = await load([["A", "thumbs_down", 1, ["Both", "Only"]], ["L", "thumbs_up", 200, ["Both"]]])
    expect(["Both", "Only"].map(cut)).toEqual([0.15, 0.3])
  })

  it("halves the cut for an artist who is also similar to a saved one (T2, #313)", async () => {
    const cut = await load([["A", "thumbs_down", 1, ["Both", "Only"]], ["S", "saved", 200, ["Both"]]])
    expect(["Both", "Only"].map(cut)).toEqual([0.15, 0.3])
  })

  it("does not let a saved artist who was passed on later halve its own cut", async () => {
    const cut = await load([["A", "thumbs_down", 1, ["Near"]], ["A", "saved", 1, ["Near"]]])
    expect(cut("Near")).toBe(0.3)
  })

  it("does not let a saved credit a passed artist leads, or another spelling of one, halve the cut (T17, #313)", async () => {
    const cut = await load([
      ["Pa Ss", "thumbs_down", 1, ["Near", "Close", "Other"]],
      ["Pa Ss & Guest", "saved", 1, ["Near"]],
      ["PA SS!", "thumbs_up", 1, ["Close"]],
      ["Pa Ssx & Guest", "saved", 1, ["Other"]],
    ])
    expect([cut("Near"), cut("Close")]).toEqual([0.3, 0.3])
    expect(cut("Other")).toBe(0.15) // "Pa Ssx" is someone else: that save still halves it
  })

  it("names a passed artist by the start's keys, also one too old to look up (T17, #313)", async () => {
    lf.similars.set("A", [{ name: "Near", match: 1 }])
    lf.similars.set("Pa Ss & Guest", [{ name: "Near", match: 1 }])
    const { client } = createFakeSupabase({
      artists: ["A", "Pa Ss", "Pa Ss & Guest"].map((name) => ({ id: name, name })),
      feedback: ["A", "Pa Ss"].map((name) => ({ id: name, user_id: "u1", artist_id: name, signal: "thumbs_down", deleted_at: null, created_at: daysAgo(400) })),
      saves: [{ id: "S", user_id: "u1", artist_id: "Pa Ss & Guest", created_at: daysAgo(1) }],
      recommendation_cache: [{ id: "A", user_id: "u1", artist_id: "A", seen_at: daysAgo(1) }],
    })
    const cut = await loadPassCut(client, "u1", preloadExclusionRows(client, "u1", NOW), NOW, Promise.resolve(new Set(["a", "pa ss"])))
    expect(cut("Near")).toBe(0.3)
  })

  it("reads names in one request however many likes there are, newest first", async () => {
    const likes = Array.from({ length: 3000 }, (_, i) => `L${i}`)
    lf.similars.set("A", [{ name: "Near", match: 1 }])
    lf.similars.set("L2999", [{ name: "Near", match: 1 }])
    const { client } = createFakeSupabase({
      artists: ["A", ...likes].map((name) => ({ id: name, name })),
      feedback: [
        { id: "A", user_id: "u1", artist_id: "A", signal: "thumbs_down", deleted_at: null, created_at: daysAgo(1) },
        ...likes.map((l, i) => ({ id: l, user_id: "u1", artist_id: l, signal: "thumbs_up", deleted_at: null, created_at: daysAgo(3000 - i) })),
      ],
    })
    const from = client.from.bind(client)
    let artistReads = 0
    client.from = ((t: string) => (t === "artists" && artistReads++, from(t))) as typeof client.from
    const cut = await loadPassCut(client, "u1", preloadExclusionRows(client, "u1", NOW), NOW)
    expect(artistReads).toBe(1)
    expect(cut("Near")).toBe(0.15) // the newest like is among those read
  })

  it("looks a liked and saved artist up once, and reads the 10 newest likes and saves together", async () => {
    const likes: [string, "thumbs_up" | "saved", number, string[]][] = Array.from({ length: 12 }, (_, i) => [`L${i}`, i % 2 ? "saved" : "thumbs_up", i + 1, [`N${i}`]])
    const cut = await load([["A", "thumbs_down", 1, [...likes.map((l) => `N${l[0].slice(1)}`), "Other"]], ...likes, ["L0", "saved", 1, ["N0"]]])
    expect([cut("N0"), cut("N9"), cut("N10"), cut("N11"), cut("Other")]).toEqual([0.15, 0.15, 0.3, 0.3, 0.3])
    expect(lf.calls.similar.filter((n) => n.startsWith("L"))).toHaveLength(10)
  })

  it("dates a save by its own created_at: one 100 days old beats ten likes 300 days old, with no Feed row", async () => {
    for (const [n, similar] of [["A", ["Near save", "Near like"]], ["S", ["Near save"]], ["L9", ["Near like"]]] as const) lf.similars.set(n, similar.map((x) => ({ name: x, match: 1 })))
    const likes = Array.from({ length: 10 }, (_, i) => `L${i}`)
    for (const l of likes.slice(0, 9)) lf.similars.set(l, [{ name: `Else ${l}`, match: 1 }])
    const { client } = createFakeSupabase({
      artists: ["A", "S", ...likes].map((name) => ({ id: name, name })),
      feedback: [
        { id: "A", user_id: "u1", artist_id: "A", signal: "thumbs_down", deleted_at: null, created_at: daysAgo(1) },
        ...likes.map((l, i) => ({ id: l, user_id: "u1", artist_id: l, signal: "thumbs_up", deleted_at: null, created_at: daysAgo(300 + i) })),
      ],
      saves: [{ id: "S", user_id: "u1", artist_id: "S", created_at: daysAgo(100) }],
      recommendation_cache: [{ id: "A", user_id: "u1", artist_id: "A", seen_at: daysAgo(1) }],
    })
    const cut = await loadPassCut(client, "u1", preloadExclusionRows(client, "u1", NOW), NOW)
    expect([cut("Near save"), cut("Near like")]).toEqual([0.15, 0.3]) // the oldest like is the one left out, not the save
  })

  it("a like and a save of one artist: the newer date counts", async () => {
    lf.similars.set("A", [{ name: "N", match: 1 }])
    const likes = Array.from({ length: 10 }, (_, i) => `L${i}`)
    for (const l of likes) lf.similars.set(l, [{ name: "N", match: 1 }])
    lf.similars.set("B", [{ name: "N", match: 1 }])
    lf.similars.set("C", [{ name: "N", match: 1 }])
    const { client } = createFakeSupabase({
      artists: ["A", "B", "C", ...likes].map((name) => ({ id: name, name })),
      feedback: [
        { id: "A", user_id: "u1", artist_id: "A", signal: "thumbs_down", deleted_at: null, created_at: daysAgo(1) },
        ...likes.map((l) => ({ id: l, user_id: "u1", artist_id: l, signal: "thumbs_up", deleted_at: null, created_at: daysAgo(200) })),
        { id: "B", user_id: "u1", artist_id: "B", signal: "thumbs_up", deleted_at: null, created_at: daysAgo(400) },
        { id: "C", user_id: "u1", artist_id: "C", signal: "thumbs_up", deleted_at: null, created_at: daysAgo(5) },
      ],
      saves: [{ id: "B", user_id: "u1", artist_id: "B", created_at: daysAgo(5) }, { id: "C", user_id: "u1", artist_id: "C", created_at: daysAgo(400) }],
      recommendation_cache: [{ id: "A", user_id: "u1", artist_id: "A", seen_at: daysAgo(1) }],
    })
    await loadPassCut(client, "u1", preloadExclusionRows(client, "u1", NOW), NOW)
    // 12 candidates, 10 looked up: B (liked 400 days ago, saved 5) and C (liked 5, saved 400) both stay in
    expect(lf.calls.similar).toContain("B")
    expect(lf.calls.similar).toContain("C")
  })

  it("a saved artist passed on later keeps its pass's date", async () => {
    lf.similars.set("A", [{ name: "N", match: 1 }])
    const { client } = createFakeSupabase({
      artists: [{ id: "A", name: "A" }],
      feedback: [{ id: "A", user_id: "u1", artist_id: "A", signal: "thumbs_down", deleted_at: null, created_at: daysAgo(40) }],
      saves: [{ id: "A", user_id: "u1", artist_id: "A", created_at: daysAgo(2) }],
      recommendation_cache: [],
    })
    const cut = await loadPassCut(client, "u1", preloadExclusionRows(client, "u1", NOW), NOW)
    expect(cut("N")).toBeCloseTo(0.15) // a 40-day-old pass counts half; the save does not make it new
  })

  it("reads only the 20 newest passes", async () => {
    const cut = await load(Array.from({ length: 25 }, (_, i) => [`P${i}`, "thumbs_down", i + 1, [`S${i}`]]))
    expect([cut("S19"), cut("S20")]).toEqual([0.3, 0])
    expect(lf.calls.similar).toHaveLength(20)
  })

  it("leaves out a list Last.fm is slow to answer and keeps the others", async () => {
    const answer = lf.similarArtists
    vi.useFakeTimers()
    vi.spyOn(lf, "similarArtists").mockImplementation((n) => n === "Slow" ? new Promise(() => {}) : answer(n))
    const loading = load([["Slow", "thumbs_down", 1, ["X"]], ["A", "thumbs_down", 1, ["Y"]]])
    await vi.advanceTimersByTimeAsync(2000)
    const cut = await loading
    expect([cut("X"), cut("Y")]).toEqual([0, 0.3])
  })

  it("leaves out a list Last.fm failed to send and keeps the others (#349)", async () => {
    const answer = lf.similarArtists
    vi.spyOn(lf, "similarArtists").mockImplementation((n) => n === "Down" ? Promise.reject(new Error("lastfm getSimilar 500")) : answer(n))
    const cut = await load([["Down", "thumbs_down", 1, ["X"]], ["A", "thumbs_down", 1, ["Y"]]])
    expect([cut("X"), cut("Y")]).toEqual([0, 0.3])
  })

  it("dates a verdict without a Feed row by its feedback row", async () => {
    lf.similars.set("New", [{ name: "X", match: 1 }])
    lf.similars.set("Old", [{ name: "Y", match: 1 }])
    const { client } = createFakeSupabase({
      artists: [{ id: "New", name: "New" }, { id: "Old", name: "Old" }],
      feedback: [["New", 2], ["Old", 200]].map(([id, d]) => ({ id, user_id: "u1", artist_id: id, signal: "thumbs_down", deleted_at: null, created_at: daysAgo(d as number) })),
      recommendation_cache: [],
    })
    const cut = await loadPassCut(client, "u1", preloadExclusionRows(client, "u1", NOW), NOW)
    expect([cut("X"), cut("Y")]).toEqual([0.3, 0])
  })

  it("asks Last.fm nothing without passes, and cuts nothing when a read fails", async () => {
    await load([["L", "thumbs_up", 1, ["X"]]])
    expect(lf.calls.similar).toEqual([])
    expect((await load([["A", "thumbs_down", 1, ["X"]]], { artists: "error" }))("X")).toBe(0)
  })
})

it("cutFor steps halfway for a faded pass", () => {
  expect(cutFor(1.5)).toBeCloseTo(0.4)
})

it("withCut lowers a score below zero too", () => {
  expect(withCut(0.5, 0.3)).toBeCloseTo(0.35)
  expect(withCut(-0.1, 0.3)).toBeCloseTo(-0.13)
  for (const s of [0.5, 0, -0.1]) expect(withoutCut(withCut(s, 0.65), 0.65)).toBeCloseTo(s)
})
