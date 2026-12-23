import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/data/cold-start-seeds.json", () => ({ default: { seeds: ["Melt-Banana", "Two Words & Guest", "Three Words Here", "Four", "Fifth One", "Sixth One", "Seventh One", "Eighth One", "Ninth One"].map((name) => ({ name })) } }))

const tagTopArtists = vi.hoisted(() => vi.fn())
vi.mock("@/lib/lastfm", () => ({ lastfm: { tagTopArtists } }))

import { artistNameKey } from "@/lib/artist-identity/name-key"
import { createFakeSupabase } from "@/lib/recommendation/__fixtures__/fake-supabase"
import type { createServiceClient } from "@/lib/supabase/server"
import { curatedArtists, readStart } from "./start"

describe("readStart when Last.fm fails on one genre tag (#352)", () => {
  it("that tag seeds nothing this build; the other genres still do", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(console, "log").mockImplementation(() => {})
    tagTopArtists.mockImplementation(async (tag: string) => {
      if (tag === "jazz") throw new Error("lastfm tag 500")
      return ["Rock Seed"]
    })
    const db = createFakeSupabase({ users: [{ id: "u1", selected_genres: ["jazz", "rock"], lastfm_taste: null, statsfm_taste: null }] })
    const none = Promise.resolve({ data: [], error: null })
    const start = await readStart(db.client as unknown as ReturnType<typeof createServiceClient>, "u1", { thumbsUp: none, thumbsDown: none, saved: none } as never)
    expect(start.names).toContain("Rock Seed")
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('tag_fail tag="jazz"'))
    expect(start.tags).toEqual({ asked: 2, failed: 1 })
  })

  it("every tag failing is counted, also when a pick seeds the build (the verdict reads it only with no starting artists)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(console, "log").mockImplementation(() => {})
    tagTopArtists.mockRejectedValue(new Error("lastfm tag 500"))
    const none = Promise.resolve({ data: [], error: null })
    const read = (tables: Record<string, Record<string, unknown>[]>) =>
      readStart(createFakeSupabase({ users: [{ id: "u1", selected_genres: ["jazz", "rock"], lastfm_taste: null, statsfm_taste: null }], ...tables }).client as unknown as ReturnType<typeof createServiceClient>, "u1", { thumbsUp: none, thumbsDown: none, saved: none } as never)
    expect(await read({})).toMatchObject({ names: [], tags: { asked: 2, failed: 2 } })
    expect(await read({ seed_artists: [{ user_id: "u1", name: "Pick" }] })).toMatchObject({ names: ["Pick"], tags: { asked: 2, failed: 2 } })
    tagTopArtists.mockReset()
  })
})

describe("curatedArtists (T3, #313)", () => {
  beforeEach(() => void vi.spyOn(Math, "random").mockReturnValue(0.5)) // one draw every time
  const drawn = () => curatedArtists() // the first five of the draw
  const passed = (...names: string[]) => new Set(names.map(artistNameKey))

  it("is five, and the same draw when nobody was passed", () => {
    expect(drawn()).toHaveLength(5)
    expect(curatedArtists(new Set())).toEqual(drawn())
  })

  it("skips passed ones by name key and refills to five from the rest of the draw, in order", () => {
    const withoutMelt = curatedArtists(passed("Meltbanana"))
    expect(withoutMelt).toHaveLength(5)
    expect(withoutMelt).not.toContain("Melt-Banana")
    const four = drawn().slice(0, 4)
    expect(curatedArtists(passed(...four))).toHaveLength(5) // four of the first five passed: still five
    for (const n of four) expect(curatedArtists(passed(...four))).not.toContain(n)
  })

  it("skips a credit a passed artist leads", () => {
    expect(curatedArtists(passed("Two Words"))).not.toContain("Two Words & Guest")
  })

  it("when all are passed, the first five of the draw stay", () => {
    expect(curatedArtists(passed("Melt Banana", "Two Words", "Three Words Here", "Four", "Fifth One", "Sixth One", "Seventh One", "Eighth One", "Ninth One", "Meltbanana"))).toEqual(drawn())
  })
})
