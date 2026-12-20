import { afterEach, describe, expect, it, vi } from "vitest"
import { currentFavourites, fillGenres, likedArtists, mergeLiked, pickerTags, sampleHistorySeeds, type LikedArtist, type StoredTaste } from "./taste"

const artist = (name: string, o: Partial<LikedArtist> = {}): LikedArtist =>
  ({ name, plays: 100, score: 0, genres: [], ...o })
const taste = (...liked: LikedArtist[]): StoredTaste => ({ at: "2026-12-20T00:00:00.000Z", count: liked.length, liked })
const names = (l: { name: string }[]) => l.map((a) => a.name)

afterEach(() => vi.restoreAllMocks())

describe("likedArtists", () => {
  it("heavy listener: 100 plays counts at any rank, 99 past the top 20 does not", () => {
    const big = Array.from({ length: 30 }, (_, i) => ({ name: `Big${i}`, plays: 1000 - i }))
    expect(names(likedArtists([...big, { name: "Hundred", plays: 100 }, { name: "NinetyNine", plays: 99 }])))
      .toEqual([...names(big), "Hundred"])
  })

  it("light listener: top 20 with 25+ plays counts, one-offs never do", () => {
    expect(names(likedArtists([{ name: "Fav", plays: 25 }, { name: "Near", plays: 24 }, { name: "Once", plays: 1 }]))).toEqual(["Fav"])
  })

  it("ranks by plays in the past year, the last six months three times over; five plays is the least", () => {
    const liked = likedArtists([
      { name: "LastSpring", plays: 60, year: 60, recent: 0 },
      { name: "ThisMonth", plays: 30, year: 30, recent: 30 },
      { name: "Four", plays: 4, year: 4, recent: 4 },
    ])
    expect(liked.map((a) => [a.name, a.score])).toEqual([["LastSpring", 60], ["ThisMonth", 90]])
  })

  it("an old favourite hardly played this year stays known, but is not a current one", () => {
    expect(likedArtists([{ name: "Old", plays: 2000, year: 2 }, { name: "Now", plays: 40, year: 40 }]))
      .toEqual([artist("Old", { plays: 2000 }), artist("Now", { plays: 40, score: 40 })])
  })

  it("only the 50 most played of the year are current", () => {
    const year = Array.from({ length: 70 }, (_, i) => ({ name: `A${i}`, plays: 200 - i, year: 200 - i }))
    const current = currentFavourites(likedArtists(year))
    expect(names(current)).toEqual(names(year.slice(0, 50)))
  })

  it("six-month plays stand in when the year is missing", () => {
    expect(likedArtists([{ name: "New", plays: 12, recent: 10 }])[0].score).toBe(30)
  })

  it("placeholder names are never favourites", () => {
    expect(likedArtists([{ name: "Various Artists", plays: 900 }, { name: "[unknown]", plays: 900 }])).toEqual([])
  })

  it("no counts, no favourites", () => {
    expect(likedArtists([{ name: "Unknown" }])).toEqual([])
    expect(likedArtists([])).toEqual([])
  })
})

describe("mergeLiked", () => {
  it("takes the higher count, never the sum, across spellings", () => {
    const merged = mergeLiked(
      taste(artist("Burial", { plays: 300, genres: ["dubstep"] })),
      taste(artist("burial", { plays: 250, score: 40 })),
    )
    expect(merged).toEqual([artist("Burial", { plays: 300, score: 40, genres: ["dubstep"] })])
  })
  it("rows stored before scores use their six-month plays", () => {
    const old = { name: "Old", plays: 900, recent: 0, allTime: true, genres: [] }
    const fresh = { name: "Fresh", plays: 40, recent: 30, allTime: false, genres: [] }
    expect(mergeLiked(taste(old as never, fresh as never)).map((a) => [a.name, a.score])).toEqual([["Old", 0], ["Fresh", 30]])
  })
  it("no source connected", () => expect(mergeLiked(null, undefined)).toEqual([]))
})

describe("sampleHistorySeeds", () => {
  const old = Array.from({ length: 20 }, (_, i) => artist(`Old${i}`, { plays: 5000 }))
  const current = Array.from({ length: 4 }, (_, i) => artist(`Now${i}`, { score: 20 }))

  it("old favourites only fill what current ones leave empty, with no repeats", () => {
    const seeds = sampleHistorySeeds([...old, ...current], 9)
    expect(seeds.slice(0, 4).sort()).toEqual(names(current))
    expect(new Set(seeds).size).toBe(9)
    expect(sampleHistorySeeds([...old, ...current], 3).every((n) => n.startsWith("Now"))).toBe(true)
  })
  it("twice the plays means twice the odds, but does not decide it", () => {
    const pool = [artist("Huge", { score: 900 }), artist("Small", { score: 100 })]
    const firsts = Array.from({ length: 2000 }, () => sampleHistorySeeds(pool, 1)[0])
    const huge = firsts.filter((n) => n === "Huge").length / 2000
    expect(huge).toBeGreaterThan(0.85)
    expect(huge).toBeLessThan(0.95)
  })
})

describe("genres", () => {
  it("keeps only tags the picker has, whatever their spelling", () => {
    expect(pickerTags(["Black Metal", "black-metal", "seen live"])).toEqual(["black-metal"])
  })
  it("fills up to the minimum by plays, and never touches a full pick", () => {
    const liked = [artist("A", { plays: 900, genres: ["x"] }), artist("B", { plays: 100, genres: ["y", "jazz"] })]
    expect(fillGenres(["jazz"], liked, 3)).toEqual(["jazz", "x", "y"])
    expect(fillGenres(["a", "b", "c"], liked, 3)).toEqual(["a", "b", "c"])
    expect(fillGenres(["jazz"], [], 3)).toEqual(["jazz"])
  })
  it("fills from what they play now first, then from old favourites", () => {
    const liked = [artist("Old", { plays: 9000, genres: ["x"] }), artist("Now", { score: 10, genres: ["y"] })]
    expect(fillGenres([], liked, 3)).toEqual(["y", "x"])
    expect(fillGenres([], liked, 1)).toEqual(["y"])
  })
})
