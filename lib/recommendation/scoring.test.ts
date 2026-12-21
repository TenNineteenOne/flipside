import { describe, it, expect } from "vitest"
import type { Artist } from "@/lib/music-provider/types"
import { bleedScore, makeScorer, tierMultiplier } from "./score"
import { UNDERGROUND_MAX_POPULARITY } from "./types"

describe("tierMultiplier (exponential decay)", () => {
  it("returns 1.0 at popularity 0", () => {
    expect(tierMultiplier(0)).toBe(1.0)
  })

  it("heavily penalizes high popularity", () => {
    expect(tierMultiplier(50)).toBeLessThan(0.10)
    expect(tierMultiplier(70)).toBeLessThan(0.05)
    expect(tierMultiplier(100)).toBeLessThan(0.01)
  })

  it("preserves most of the score for low popularity", () => {
    expect(tierMultiplier(5)).toBeGreaterThan(0.7)
    expect(tierMultiplier(10)).toBeGreaterThan(0.5)
  })

  it("is monotonically decreasing", () => {
    let prev = tierMultiplier(0)
    for (let p = 1; p <= 100; p++) {
      const curr = tierMultiplier(p)
      expect(curr).toBeLessThan(prev)
      prev = curr
    }
  })

  it("has no cliff between pop 30 and pop 31", () => {
    const at30 = tierMultiplier(30)
    const at31 = tierMultiplier(31)
    // Old step function had a 4x cliff (1.0 -> 0.25). Smooth curve should be < 10% difference.
    const ratio = at30 / at31
    expect(ratio).toBeLessThan(1.1)
    expect(ratio).toBeGreaterThan(1.0)
  })

  it("always returns a positive value", () => {
    for (let p = 0; p <= 100; p++) {
      expect(tierMultiplier(p)).toBeGreaterThan(0)
    }
  })
})

describe("UNDERGROUND_MAX_POPULARITY", () => {
  it("is pinned to 50 so the engine filter and UI cliff stay aligned", () => {
    // Changing this value requires updating the curve-preview cliff, excluded-zone
    // shading, and user-facing docs that promise "never above X popularity".
    expect(UNDERGROUND_MAX_POPULARITY).toBe(50)
  })
})

describe("makeScorer", () => {
  const artist = (popularity: number, name = "A"): Artist => ({ id: name, name, genres: ["g1", "g2", "g3"], imageUrl: null, popularity })
  const scorer = (o: Partial<Parameters<typeof makeScorer>[0]> = {}) =>
    makeScorer({ popularityCurve: 0.95, undergroundMode: false, played: new Set(), ...o })

  it("scores the tier and the seed relevance", () => {
    const score = scorer()(artist(0), ["s"], "src").score
    expect(score).toBeCloseTo(0.8 * 1 + 0.2 * (1 / Math.sqrt(6)))
    expect(scorer()(artist(0), ["a", "b", "c", "d", "e", "f"], "src").score).toBeCloseTo(0.8 + 0.2) // relevance tops out at 6 seeds
    expect(scorer({ popularityCurve: 0.9 })(artist(20), ["s"], "src").score).toBeLessThan(scorer()(artist(20), ["s"], "src").score)
  })

  it("takes 0.08 off above popularity 50, not at 50", () => {
    const at = (p: number) => scorer({ popularityCurve: 1 })(artist(p), ["s"], "src").score
    expect(at(50)).toBeCloseTo(at(51) + 0.08)
  })

  it("squares the obscurity in underground mode", () => {
    const base = scorer()(artist(20), ["s"], "src").score
    expect(scorer({ undergroundMode: true })(artist(20), ["s"], "src").score).toBeCloseTo(base * 0.8 ** 2)
  })

  it("applies the pass cut of that name", () => {
    const base = scorer()(artist(20, "Near"), ["s"], "src").score
    const cut = scorer({ passCut: (name) => (name === "Near" ? 0.5 : 0) })
    expect(cut(artist(20, "Near"), ["s"], "src").score).toBeCloseTo(base * 0.5)
    expect(cut(artist(20, "Far"), ["s"], "src").score).toBeCloseTo(base)
  })

  it("keeps the source, two seeds, two genres and an empty track list", () => {
    const card = scorer()(artist(20), ["s1", "s2", "s3"], "multi_source")
    expect([card.source, card.why.sourceArtists, card.why.genres, card.artist.topTracks]).toEqual(["multi_source", ["s1", "s2"], ["g1", "g2"], []])
  })

  it("labels a card played only when every source shown is a played artist", () => {
    const played = new Set(["s1", "s2"])
    expect(scorer({ played })(artist(20), ["S1", "s2"], "src").why.played).toBe(true)
    expect(scorer({ played })(artist(20), ["s1", "other"], "src").why.played).toBeUndefined()
    expect(scorer({ played })(artist(20), ["s1", "s2", "other"], "src").why.played).toBe(true) // only the first two are shown
    expect(scorer({ played })(artist(20), [], "src").why.played).toBeUndefined()
  })
})

describe("bleedScore", () => {
  const artist = (popularity: number): Artist => ({ id: "a", name: "A", genres: [], imageUrl: null, popularity })

  it("is the main-pool formula at relevance 0.3 plus the 0.08 bleed bonus", () => {
    expect(bleedScore(artist(0), { popularityCurve: 0.95 })).toBeCloseTo(0.8 + 0.2 * 0.3 + 0.08)
  })

  it("takes the mainstream penalty, the underground square and the pass cut", () => {
    const base = bleedScore(artist(60), { popularityCurve: 1 })
    expect(base).toBeCloseTo(0.8 + 0.06 + 0.08 - 0.08)
    expect(bleedScore(artist(60), { popularityCurve: 1, undergroundMode: true })).toBeCloseTo((0.8 + 0.06) * 0.4 ** 2 + 0.08 - 0.08)
    expect(bleedScore(artist(60), { popularityCurve: 1, passCut: () => 0.5 })).toBeCloseTo(base * 0.5)
  })
})
