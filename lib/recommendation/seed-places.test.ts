import { describe, it, expect } from "vitest"
import { shareSeedPlaces } from "./seed-places"

const names = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`)
const share = (cap: number, h: number, p: number, l: number, g: number, f = 0) => {
  const out = shareSeedPlaces(cap, {
    history: names("h", h), picks: names("p", p), likes: names("l", l), genres: names("g", g), filler: names("f", f),
  })
  return ["h", "p", "l", "g", "f"].map((c) => out.filter((n) => n.startsWith(c)).length)
}

describe("shareSeedPlaces", () => {
  it.each([
    // cap, history, picks, likes, genres, filler → places each
    ["10 with history", [10, 5, 50, 10, 99, 9], [5, 2, 2, 1, 0]],
    ["10 without history", [10, 0, 50, 10, 99, 0], [0, 5, 4, 1, 0]],
    ["15 with history", [15, 7, 50, 10, 99, 9], [7, 4, 3, 1, 0]],
    ["15 without history", [15, 0, 50, 10, 99, 0], [0, 8, 6, 1, 0]],
    ["no likes: picks take theirs", [10, 5, 50, 0, 99, 9], [5, 4, 0, 1, 0]],
    ["few picks: likes take theirs", [10, 0, 1, 10, 99, 0], [0, 1, 8, 1, 0]],
    ["no genres: the place goes to picks", [10, 5, 50, 10, 0, 9], [5, 3, 2, 0, 0]],
    ["few picks and likes: genres fill", [10, 5, 1, 1, 99, 9], [5, 1, 1, 3, 0]],
    ["filler comes last", [10, 5, 1, 1, 1, 9], [5, 1, 1, 1, 2]],
    ["filler alone", [10, 0, 0, 0, 0, 9], [0, 0, 0, 0, 9]],
    ["nothing", [10, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0]],
  ] as [string, [number, number, number, number, number, number], number[]][])("%s", (_, args, want) => {
    expect(share(...args)).toEqual(want)
  })

  it("an artist in several groups uses one place", () => {
    const out = shareSeedPlaces(10, { history: ["A"], picks: ["a", "B", "C"], likes: ["b"], genres: ["c", "D"], filler: ["A", "d"] })
    expect(out.map((n) => n.toLowerCase()).sort()).toEqual(["a", "b", "c", "d"])
  })
})
