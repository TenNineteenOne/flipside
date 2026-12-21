import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/data/cold-start-seeds.json", () => ({ default: { seeds: ["Melt-Banana", "Two Words & Guest", "Three Words Here", "Four", "Fifth One", "Sixth One", "Seventh One", "Eighth One", "Ninth One"].map((name) => ({ name })) } }))

import { artistNameKey } from "@/lib/artist-identity/name-key"
import { curatedArtists } from "./start"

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
