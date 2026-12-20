import { beforeEach, describe, expect, it, vi } from "vitest"
import { createFakeSupabase } from "./__fixtures__/fake-supabase"
import type { FakeLastfm } from "./__fixtures__/fake-lastfm"

vi.mock("@/lib/lastfm", async () => ({
  lastfm: (await import("./__fixtures__/fake-lastfm")).createFakeLastfm(),
}))

import { lastfm } from "@/lib/lastfm"
import { preloadExclusionRows } from "./exclusions"
import { cutFor, loadPassCut, withCut } from "./pass-cut"

const lf = lastfm as FakeLastfm
const NOW = new Date("2026-12-20T12:00:00Z")
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString()

/** One verdict per entry: [artist, signal, days ago, its similar artists]. */
function load(verdicts: [string, "thumbs_down" | "thumbs_up", number, string[]][], fail = {}) {
  for (const [name, , , similar] of verdicts) lf.similars.set(name, similar.map((n) => ({ name: n, match: 1 })))
  const { client } = createFakeSupabase({
    artists: verdicts.map(([name]) => ({ id: name, name })),
    // created_at is the first verdict ever: it must not decide the age.
    feedback: verdicts.map(([name, signal]) => ({ id: name, user_id: "u1", artist_id: name, signal, deleted_at: null, created_at: daysAgo(400) })),
    recommendation_cache: verdicts.map(([name, , days]) => ({ id: name, user_id: "u1", artist_id: name, seen_at: daysAgo(days) })),
  }, { fail })
  return loadPassCut(client, "u1", preloadExclusionRows(client, "u1", NOW), NOW)
}

beforeEach(() => lf.reset())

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

  it("reads only the 20 newest passes", async () => {
    const cut = await load(Array.from({ length: 25 }, (_, i) => [`P${i}`, "thumbs_down", i + 1, [`S${i}`]]))
    expect([cut("S19"), cut("S20")]).toEqual([0.3, 0])
    expect(lf.calls.similar).toHaveLength(20)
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
})
