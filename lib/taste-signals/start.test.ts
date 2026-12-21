import { describe, it, expect, vi } from "vitest"

vi.mock("@/data/cold-start-seeds.json", () => ({ default: { seeds: ["Melt-Banana", "Two Words & Guest", "Three Words Here", "Four", "Fifth One"].map((name) => ({ name })) } }))

import { artistNameKey } from "@/lib/artist-identity/name-key"
import { curatedArtists } from "./start"

describe("curatedArtists (T3, #313)", () => {
  const five = curatedArtists().sort()
  const passed = (...names: string[]) => new Set(names.map(artistNameKey))

  it("skips the passed ones, by name key, and keeps the draw of the rest", () => {
    expect(curatedArtists(passed("Meltbanana")).sort()).toEqual(five.filter((n) => n !== "Melt-Banana"))
    expect(curatedArtists(passed("Three Words Here", "Fifth One")).sort()).toEqual(["Four", "Melt-Banana", "Two Words & Guest"])
  })

  it("skips a credit a passed artist leads", () => {
    expect(curatedArtists(passed("Two Words")).sort()).toEqual(five.filter((n) => n !== "Two Words & Guest"))
  })

  it("keeps all five when none is left, and when nobody was passed", () => {
    expect(curatedArtists(passed(...five)).sort()).toEqual(five)
    expect(curatedArtists().sort()).toEqual(five)
  })
})
