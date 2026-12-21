import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createFakeSupabase } from "./__fixtures__/fake-supabase"
import type { FakeLastfm } from "./__fixtures__/fake-lastfm"

vi.mock("@/lib/lastfm", async () => ({
  lastfm: (await import("./__fixtures__/fake-lastfm")).createFakeLastfm(),
}))

import { lastfm } from "@/lib/lastfm"
import { preloadExclusionRows } from "@/lib/taste-signals/gate"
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

  it("looks a liked and saved artist up once, and reads the 10 newest likes and saves together", async () => {
    const likes: [string, "thumbs_up" | "saved", number, string[]][] = Array.from({ length: 12 }, (_, i) => [`L${i}`, i % 2 ? "saved" : "thumbs_up", i + 1, [`N${i}`]])
    const cut = await load([["A", "thumbs_down", 1, [...likes.map((l) => `N${l[0].slice(1)}`), "Other"]], ...likes, ["L0", "saved", 1, ["N0"]]])
    expect([cut("N0"), cut("N9"), cut("N10"), cut("N11"), cut("Other")]).toEqual([0.15, 0.15, 0.3, 0.3, 0.3])
    expect(lf.calls.similar.filter((n) => n.startsWith("L"))).toHaveLength(10)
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
