import { afterEach, describe, expect, it, vi } from "vitest"
import { fillGenres, likedArtists, mergeLiked, pickerTags, sampleHistorySeeds, type LikedArtist, type StoredTaste } from "./taste"

const artist = (name: string, o: Partial<LikedArtist> = {}): LikedArtist =>
  ({ name, plays: 100, recent: 0, allTime: true, genres: [], ...o })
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

  it("a new favourite counts from 10 recent plays, and is not a lifetime one", () => {
    expect(likedArtists([{ name: "New", plays: 12, recent: 10 }, { name: "Nine", plays: 12, recent: 9 }]))
      .toEqual([artist("New", { plays: 12, recent: 10, allTime: false })])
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
      taste(artist("burial", { plays: 250, recent: 40, allTime: false })),
    )
    expect(merged).toEqual([artist("Burial", { plays: 300, recent: 40, genres: ["dubstep"] })])
  })
  it("no source connected", () => expect(mergeLiked(null, undefined)).toEqual([]))
})

describe("sampleHistorySeeds", () => {
  const allTime = Array.from({ length: 20 }, (_, i) => artist(`Old${i}`))
  const recent = Array.from({ length: 20 }, (_, i) => artist(`New${i}`, { recent: 20, allTime: false }))

  it("about a third are current favourites, with no repeats", () => {
    const seeds = sampleHistorySeeds([...allTime, ...recent], 9)
    expect(seeds.filter((n) => n.startsWith("New"))).toHaveLength(3)
    expect(new Set(seeds).size).toBe(9)
  })
  it("either kind covers for the other", () => {
    expect(sampleHistorySeeds(allTime, 6)).toHaveLength(6)
    expect(sampleHistorySeeds(recent, 6)).toHaveLength(6)
    expect(sampleHistorySeeds([artist("Only", { recent: 12 })], 6)).toEqual(["Only"])
  })
  it("more plays means better odds, but does not decide it", () => {
    const pool = [artist("Huge", { plays: 10_000 }), artist("Small", { plays: 100 })]
    const firsts = Array.from({ length: 2000 }, () => sampleHistorySeeds(pool, 1)[0])
    const huge = firsts.filter((n) => n === "Huge").length / 2000
    expect(huge).toBeGreaterThan(0.85) // 100 : 10 on the square-root scale = 0.91
    expect(huge).toBeLessThan(0.97)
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
})
