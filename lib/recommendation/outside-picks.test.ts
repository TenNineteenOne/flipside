import { describe, it, expect, vi } from "vitest"
import { augmentWithAdjacent, bleedLeftovers, fetchAdjacentPool, FAR_WAIT_BUDGET_MS, startOutsidePicks } from "./outside-picks"
import { withinBudget } from "@/lib/within-budget"
import type { ScoredArtist } from "./types"
import type { Artist, ArtistWithTracks } from "@/lib/music-provider/types"

function artist(id: string, name: string, popularity = 50, genre = "rock"): ArtistWithTracks {
  return { id, name, genres: [genre], imageUrl: null, popularity, topTracks: [] }
}

function scored(
  id: string,
  score: number,
  sourceArtists: string[] = [],
  genre = "rock",
  popularity = 50
): ScoredArtist {
  return {
    artist: artist(id, id, popularity, genre),
    score,
    why: { sourceArtists, genres: [genre], friendBoost: [] },
    source: "test",
  }
}

function mkArtist(id: string, pop = 40, genre = "indie"): Artist {
  return { id, name: id, genres: [genre], imageUrl: null, popularity: pop }
}

describe("augmentWithAdjacent", () => {
  function makeBase(n: number): ScoredArtist[] {
    return Array.from({ length: n }, (_, i) =>
      scored(`base${i}`, 0.9 - i * 0.01, [`Seed${i}`], "indie-rock")
    )
  }

  /** An already-fetched adjacent pool: every name resolved, tagged "indie-pop". */
  const poolOf = (names: string[], popOf: (n: string) => number = () => 30) => () =>
    Promise.resolve({
      resolved: new Map(names.map((n) => [n, mkArtist(`id_${n}`, popOf(n), "indie-pop")] as [string, Artist])),
      nameToTag: new Map(names.map((n) => [n.toLowerCase(), "indie-pop"])),
    })

  it("injects ≤10 adjacent picks at positions ≥3", async () => {
    const base = makeBase(20)
    const adjNames = Array.from({ length: 12 }, (_, i) => `adj${i}`)
    const result = await augmentWithAdjacent(base, {
      userGenres: ["indie-rock"],
      popularityCurve: 0.95,
      adjacentPool: poolOf(adjNames),
    })
    const bleedIdxs = result
      .map((r, i) => ({ r, i }))
      .filter(({ r }) => r.source === "adjacent_bleed")
      .map(({ i }) => i)
    expect(bleedIdxs.length).toBeLessThanOrEqual(10)
    for (const i of bleedIdxs) expect(i).toBeGreaterThanOrEqual(3)
    // Positions 0-2 are untouched.
    for (let i = 0; i < 3; i++) expect(result[i].source).toBe("test")
  })

  it("skips bleed when user has no selected genres", async () => {
    const base = makeBase(20)
    const adjacentPool = vi.fn(poolOf(["x"]))
    const result = await augmentWithAdjacent(base, { userGenres: [], popularityCurve: 0.95, adjacentPool })
    expect(result).toEqual(base)
    expect(adjacentPool).not.toHaveBeenCalled()
  })

  it("excludes tags already in user's selected_genres", async () => {
    // User already selected both indie-rock and indie-pop. Adjacency would
    // normally return indie-pop as a close sibling, but it should be filtered.
    const fetchedTags: string[] = []
    const fetchTagArtists = vi.fn(async (tag: string) => {
      fetchedTags.push(tag)
      return ["someArtist"]
    })
    await fetchAdjacentPool({
      userGenres: ["indie-rock", "indie-pop"],
      fetchTagArtists,
      resolveArtists: async () => new Map<string, Artist>(),
    })
    // indie-pop is in user's own selection — should not be queried.
    expect(fetchedTags).not.toContain("indie-pop")
  })

  it("fetchAdjacentPool: a tag that fails adds no names, the other tags still do (#352)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const resolveArtists = vi.fn(async () => new Map<string, Artist>())
    let asked = 0
    const fetchTagArtists = async () => {
      if (asked++ === 0) throw new Error("lastfm tag 500")
      return ["Survivor"]
    }
    const pool = await fetchAdjacentPool({ userGenres: ["indie-rock"], fetchTagArtists, resolveArtists })
    expect(pool).not.toBeNull()
    expect(resolveArtists).toHaveBeenCalledWith(["Survivor"])
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("tag_fail"))
  })

  it("fetchAdjacentPool: every tag failing leaves the pool empty and says so in the log (#352)", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const resolveArtists = vi.fn(async () => new Map<string, Artist>())
    const fetchTagArtists = async (): Promise<string[]> => { throw new Error("lastfm tag 500") }
    await fetchAdjacentPool({ userGenres: ["indie-rock"], fetchTagArtists, resolveArtists })
    expect(resolveArtists).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalledWith(expect.stringContaining("bleed_pool_down"))
  })

  it("fetchAdjacentPool does not resolve names the caller already holds", async () => {
    const resolveArtists = vi.fn(async () => new Map<string, Artist>())
    await fetchAdjacentPool(
      { userGenres: ["indie-rock"], fetchTagArtists: async () => ["Base5", "new"], resolveArtists },
      new Set(["base5"]),
    )
    expect(resolveArtists).toHaveBeenCalledWith(["new"])
  })

  it("mainstream penalty orders low-pop injections ahead of high-pop", async () => {
    const base = makeBase(20)
    const lowNames = Array.from({ length: 10 }, (_, i) => `low${i}`)
    const highNames = ["high1"]
    const result = await augmentWithAdjacent(base, {
      userGenres: ["indie-rock"],
      popularityCurve: 0.95,
      adjacentPool: poolOf([...lowNames, ...highNames], (n) => (n.startsWith("high") ? 80 : 20)),
    })
    const injected = result.filter((r) => r.source === "adjacent_bleed")
    // 10 low + 1 high candidates → all 10 low slots filled ahead of the high.
    expect(injected.every((r) => r.artist.popularity <= 50)).toBe(true)
  })

  describe("far pool (Wander farther, #205)", () => {
    const resolveAs = (genre: string) => async (names: string[]) =>
      new Map(names.map((n) => [n, mkArtist(`id_${n}`, 30, genre)] as [string, Artist]))
    const far = (names: string[]) => ({
      resolved: resolveAs("black-metal")(names),
      labelOf: (n: string) => (n.startsWith("far") ? "black metal" : undefined),
    })

    it("fills the 10 slots from the far pool first and marks them outsideUsual", async () => {
      const result = await augmentWithAdjacent(makeBase(20), {
        userGenres: ["indie-rock"],
        popularityCurve: 0.95,
        adjacentPool: poolOf(Array.from({ length: 12 }, (_, i) => `adj${i}`)),
        far: far(Array.from({ length: 12 }, (_, i) => `far${i}`)),
      })
      const farPicks = result.filter((r) => r.source === "far_pool")
      expect(farPicks).toHaveLength(10)
      expect(result.some((r) => r.source === "adjacent_bleed")).toBe(false)
      for (const p of farPicks) expect(p.why.outsideUsual).toBe("black metal")
      for (let i = 0; i < 3; i++) expect(result[i].source).toBe("test")
    })

    describe("bleedLeftovers (#302)", () => {
      const farNames = (n: number) => Array.from({ length: n }, (_, i) => `far${i}`)
      const opts = (over: object = {}) => ({ userGenres: [], popularityCurve: 0.95, far: far(farNames(12)), ...over })
      const idsOf = (list: ScoredArtist[]) => new Set(list.map((r) => r.artist.id))
      const names = (list: ScoredArtist[]) => list.map((r) => r.artist.id.replace("id_", "")).sort()

      it("gives the far artists past the 10 slots, with their label", async () => {
        const result = await augmentWithAdjacent(makeBase(20), opts())
        const left = await bleedLeftovers(idsOf(result), opts())
        expect(names(left)).toEqual(["far10", "far11"])
        for (const r of left) expect(r.why.outsideUsual).toBe("black metal")
      })

      it("a short base has fewer places than slots: the surplus picks are leftovers, not lost", async () => {
        const result = await augmentWithAdjacent(makeBase(6), opts()) // 3 places (positions 3 to 5), 10 picks
        const left = await bleedLeftovers(idsOf(result), opts())
        expect(result.filter((r) => r.source === "far_pool")).toHaveLength(3)
        expect(left).toHaveLength(9)
        expect(idsOf([...result, ...left]).size).toBe(6 + 9)
      })

      it("a base of three or fewer is returned as it was, and every far artist is a leftover", async () => {
        const base = makeBase(3)
        expect(await augmentWithAdjacent(base, opts())).toBe(base)
        expect(await bleedLeftovers(idsOf(base), opts())).toHaveLength(12)
      })

      it("includes the adjacent pool, best first, and leaves out artists above the underground limit", async () => {
        const mixed = async (ns: string[]) => new Map(ns.map((n) => [n, mkArtist(`id_${n}`, n === "far11" ? 60 : 30, "black-metal")] as [string, Artist]))
        const left = await bleedLeftovers(new Set(["id_far0"]), {
          ...opts({ undergroundMode: true, far: { resolved: mixed(farNames(12)), labelOf: () => "black metal" } }),
          userGenres: ["indie-rock"],
          adjacentPool: poolOf(["adj0", "adj1"]),
        })
        expect(names(left)).not.toContain("far11")
        expect(names(left)).not.toContain("far0")
        expect(names(left)).toContain("adj1")
        expect(left.map((r) => r.score)).toEqual([...left.map((r) => r.score)].sort((a, b) => b - a))
      })
    })

    it("adjacent bleed covers a far shortfall and is never marked", async () => {
      const result = await augmentWithAdjacent(makeBase(20), {
        userGenres: ["indie-rock"],
        popularityCurve: 0.95,
        adjacentPool: poolOf(Array.from({ length: 12 }, (_, i) => `adj${i}`)),
        far: far(["far0", "far1", "far2"]),
      })
      expect(result.filter((r) => r.source === "far_pool")).toHaveLength(3)
      const adj = result.filter((r) => r.source === "adjacent_bleed")
      expect(adj).toHaveLength(7)
      for (const a of adj) expect(a.why.outsideUsual).toBeUndefined()
    })

    it("runs with no selected genres", async () => {
      const on = await augmentWithAdjacent(makeBase(20), { userGenres: [], popularityCurve: 0.95, far: far(["far0"]) })
      expect(on.filter((r) => r.source === "far_pool")).toHaveLength(1)
    })

    it("a null far result degrades to adjacent only", async () => {
      const result = await augmentWithAdjacent(makeBase(20), {
        userGenres: ["indie-rock"],
        popularityCurve: 0.95,
        adjacentPool: poolOf(["adj0", "adj1"]),
        far: { resolved: Promise.resolve(null), labelOf: () => "x" },
      })
      expect(result.filter((r) => r.source === "adjacent_bleed")).toHaveLength(2)
    })

    it("a far pool slower than the budget is dropped: tier 1 gets adjacent only, no hang", async () => {
      vi.useFakeTimers()
      try {
        let settleFar!: (m: Map<string, Artist>) => void
        const slowFar = new Promise<Map<string, Artist>>((r) => { settleFar = r })
        const run = augmentWithAdjacent(makeBase(20), {
          userGenres: ["indie-rock"],
          popularityCurve: 0.95,
          adjacentPool: poolOf(["adj0", "adj1"]),
          far: { resolved: withinBudget(slowFar, FAR_WAIT_BUDGET_MS).then((r) => r ?? null), labelOf: () => "x" },
        })
        await vi.advanceTimersByTimeAsync(FAR_WAIT_BUDGET_MS)
        const result = await run
        expect(result.some((r) => r.source === "far_pool")).toBe(false)
        expect(result.filter((r) => r.source === "adjacent_bleed")).toHaveLength(2)
        settleFar(new Map()) // a late far result is ignored
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    })

    it("withinBudget passes a fast value through and clears its timer", async () => {
      vi.useFakeTimers()
      try {
        await expect(withinBudget(Promise.resolve("ok"), FAR_WAIT_BUDGET_MS)).resolves.toBe("ok")
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    })
  })

  it("returns base unchanged when base has ≤ startPos items", async () => {
    const tinyBase = makeBase(3)  // startPos = 3
    const result = await augmentWithAdjacent(tinyBase, {
      userGenres: ["indie-rock"],
      popularityCurve: 0.95,
      adjacentPool: poolOf(["x"]),
    })
    expect(result).toEqual(tinyBase)
  })

  it("skips adjacent-pool names the base holds", async () => {
    const base = makeBase(20)
    const result = await augmentWithAdjacent(base, {
      userGenres: ["indie-rock"],
      popularityCurve: 0.95,
      adjacentPool: () => Promise.resolve({
        resolved: new Map([
          [base[7].artist.name, mkArtist("id_dupe", 30, "indie-pop")],
          ["adjX", mkArtist("id_adjX", 30, "indie-pop")],
        ]),
        nameToTag: new Map([["adjx", "indie-pop"]]),
      }),
    })
    const bleed = result.filter((r) => r.source === "adjacent_bleed")
    expect(bleed.map((r) => r.artist.id)).toEqual(["id_adjX"])
    expect(bleed[0].why.sourceArtists).toEqual(["indie-pop"])
  })
})

describe("augmentWithAdjacent — stored score keeps the merge positions", () => {
  it("a pick that replaces a passed look-alike does not inherit its lowered score (#247)", async () => {
    const base = Array.from({ length: 20 }, (_, i) => scored(`base${i}`, i < 19 ? 0.5 - i * 0.001 : 0.48 * 0.35, [`Seed${i}`], "indie-rock"))
    const result = await augmentWithAdjacent(base, {
      userGenres: ["indie-rock"],
      popularityCurve: 0.95,
      slots: 1,
      passCut: (name) => (name === base[19].artist.name ? 0.65 : 0),
      adjacentPool: () => Promise.resolve({ resolved: new Map([["new", mkArtist("id_new", 5, "x")]]), nameToTag: new Map() }),
    })
    expect(result[19].artist.id).toBe("id_new")
    expect(result[19].score).toBeCloseTo(0.48)
  })

  it("caps every pick at the base item it replaces, so merge positions survive the feed's score sort", async () => {
    // Low base scores: raw bleed scores (~0.3) would sort above every base pick.
    const base = Array.from({ length: 20 }, (_, i) => scored(`base${i}`, 0.2 - i * 0.001, [`Seed${i}`], "indie-rock"))
    const result = await augmentWithAdjacent(base, {
      userGenres: ["indie-rock"],
      popularityCurve: 0.95,
      adjacentPool: () => Promise.resolve({
        resolved: new Map(Array.from({ length: 10 }, (_, i) => [`n${i}`, mkArtist(`id_${i}`, 10 + i * 3, "x")] as const)),
        nameToTag: new Map(),
      }),
    })
    const picks = result.filter((r) => r.source === "adjacent_bleed")
    expect(picks).toHaveLength(10)
    // The feed orders unseen rows by score: that order must be the merge order.
    const sorted = [...result].sort((x, y) => y.score - x.score)
    expect(sorted.map((r) => r.artist.id)).toEqual(result.map((r) => r.artist.id))
    // Picks land in the replaced tail slots, not as one block under the top.
    expect(result.slice(0, 10).some((r) => r.source === "adjacent_bleed")).toBe(false)
    const protectedMin = Math.min(...base.slice(0, 5).map((b) => b.score))
    for (const p of picks) expect(p.score).toBeLessThan(protectedMin)
    // Picks keep their own order: the least popular (best raw score) comes first.
    expect(picks.map((p) => p.artist.id)).toEqual(Array.from({ length: 10 }, (_, i) => `id_${i}`))
  })
})

// ── The module's interface: startOutsidePicks ────────────────────────────────

describe("startOutsidePicks", () => {
  /** A 20-card base from the user's own similar artists, one genre each, so the 25% cap never bites on its own. */
  const base = (n = 20) => Array.from({ length: n }, (_, i) => scored(`base${i}`, 0.9 - i * 0.01, [`Seed${i}`], `g${i}`))
  /** Far names that resolve to artists of `genreOf(name)`; every resolve is gated by `blocked`. */
  function outside(o: { far?: string[]; adjacent?: string[]; withHistory?: boolean; genreOf?: (n: string) => string; blocked?: Set<string> } = {}) {
    const genreOf = o.genreOf ?? ((n: string) => `genre-${n}`)
    return startOutsidePicks({
      source: "test",
      userGenres: o.adjacent ? ["indie-rock"] : [],
      adaptiveBroadening: false,
      withHistory: o.withHistory ?? false,
      popularityCurve: 0.95,
      farNames: o.far ? Promise.resolve({ names: o.far.map((name) => ({ name, label: "black metal" })), ms: 1 }) : undefined,
      primaryNames: [],
      resolve: async (names) => new Map(names.filter((n) => !o.blocked?.has(n)).map((n) => [n, mkArtist(`id_${n}`, 30, genreOf(n))] as [string, Artist])),
      fetchTagArtists: async () => o.adjacent ?? [],
    })
  }
  const far = (n: number) => Array.from({ length: n }, (_, i) => `far${i}`)
  const outsideOf = (list: ScoredArtist[]) => list.filter((s) => s.source === "far_pool" || s.source === "adjacent_bleed")
  const noCut = () => 0

  it("the owner rule (#242): at most 10 outside cards per build, 5 for someone with history favourites", async () => {
    expect(outsideOf(await outside({ far: far(15) }).pick(base(), [], noCut))).toHaveLength(10)
    expect(outsideOf(await outside({ far: far(15), withHistory: true }).pick(base(), [], noCut))).toHaveLength(5)
  })

  it("the owner rule holds late too: never more than were planned and did not land, nor more than the room", async () => {
    const o = outside({ far: far(15), withHistory: true })
    const top = await o.pick(base(), [], noCut)
    const ordered = top
    const landed = outsideOf(top).slice(0, 3) // two outside cards found no preview
    const wrote = [...top.filter((s) => !outsideOf(top).includes(s)), ...landed]
    const ids = new Set(wrote.map((s) => s.artist.id))
    expect((await o.late({ ordered, wrote, room: 9, target: 20, written: (id) => ids.has(id) })).need).toBe(2)
    expect((await o.late({ ordered, wrote, room: 1, target: 20, written: (id) => ids.has(id) })).need).toBe(1)
    const all = new Set(top.map((s) => s.artist.id))
    expect((await o.late({ ordered, wrote: top, room: 9, target: 20, written: (id) => all.has(id) })).need).toBe(0)
  })

  it("late leftovers: the far artists that got no place, never one already written, scored below every written card in order", async () => {
    const o = outside({ far: far(14) })
    const top = await o.pick(base(), [], noCut)
    const wrote = top.filter((s) => s.source !== "far_pool") // no far card found a preview
    const ids = new Set(wrote.map((s) => s.artist.id))
    const { need, tried } = await o.late({ ordered: top, wrote, room: 10, target: 20, written: (id) => ids.has(id) })
    expect(need).toBe(10)
    expect(tried.map((t) => t.artist.id).sort()).toEqual(["id_far10", "id_far11", "id_far12", "id_far13"])
    for (const t of tried) expect(t.why.outsideUsual).toBe("black metal")
    const lowest = Math.min(...wrote.map((s) => s.score))
    expect(tried.every((t) => t.score < lowest)).toBe(true)
    expect(tried.map((t) => t.score)).toEqual([...tried.map((t) => t.score)].sort((a, b) => b - a))
  })

  it("the 25% cap: pick swaps a genre over 5 of 20 for the best of the rest of the pool", async () => {
    const b = base()
    const top = await outside({ far: far(14), genreOf: () => "black-metal" }).pick(b, b, noCut)
    expect(top.filter((s) => s.artist.genres[0] === "black-metal")).toHaveLength(5)
    // The far picks replaced base10..19; the best five of those come back.
    expect(top.filter((s) => s.source === "test").map((s) => s.artist.id).sort()).toEqual(b.slice(0, 15).map((s) => s.artist.id).sort())
  })

  it("the 25% cap late: a genre with 5 cards written comes after the others", async () => {
    const o = outside({ far: far(14), genreOf: (n) => (n === "far13" ? "folk" : "black-metal") })
    const top = await o.pick(base(), [], noCut)
    const wrote = [...top.filter((s) => s.source === "test"), ...outsideOf(top).slice(0, 5)]
    const ids = new Set(wrote.map((s) => s.artist.id))
    const { need, tried } = await o.late({ ordered: top, wrote, room: 5, target: 20, written: (id) => ids.has(id) })
    expect(need).toBe(5)
    expect(tried.map((t) => t.artist.genres[0])).toEqual(["folk", "black-metal", "black-metal", "black-metal"])
  })

  it("a bleed pool that rejects (its resolve fails) leaves pick and late standing, with the far picks (#349)", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    const o = startOutsidePicks({
      source: "test",
      userGenres: ["indie-rock"],
      adaptiveBroadening: false,
      withHistory: false,
      popularityCurve: 0.95,
      farNames: Promise.resolve({ names: far(3).map((name) => ({ name, label: "black metal" })), ms: 1 }),
      primaryNames: [],
      resolve: async (names, pool) => {
        if (pool === "bleed") throw new Error("db down")
        return new Map(names.map((n) => [n, mkArtist(`id_${n}`, 30, `genre-${n}`)] as [string, Artist]))
      },
      fetchTagArtists: async () => ["someone"],
    })
    const top = await o.pick(base(), [], noCut)
    expect(outsideOf(top)).toHaveLength(3)
    const wrote = top.filter((s) => s.source === "test")
    await expect(o.late({ ordered: top, wrote, room: 5, target: 20, written: () => false })).resolves.toBeDefined()
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("bleed_pool_fail"))
    spy.mockRestore()
  })

  it("no genres and no far pool: the base is kept (then capped), and nothing is tried late", async () => {
    const o = outside()
    const b = base()
    expect(await o.pick(b, [], noCut)).toEqual(b)
    expect((await o.late({ ordered: b, wrote: [], room: 20, target: 20, written: () => false })).tried).toEqual([])
  })
})
