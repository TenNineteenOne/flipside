import { describe, expect, it } from "vitest"
import { NO_TALLIES, isOutage, nextStep, weeklyOutcome, type RunTallies } from "./build-verdict"

/** A run that got to tier 1 and confirmed nothing, with no failures: an ordinary empty run. */
const empty = (over: Partial<RunTallies> = {}): RunTallies => ({
  ...NO_TALLIES, seeds: 3, names: 40, lookups: 30, found: 20, picked: 12, previews: 5, ...over,
})
/** Names were found and the gate kept every one out. */
const keptOut = (over: Partial<RunTallies> = {}) => empty({ picked: 0, previews: 0, ...over })
/** Every starting artist's similar-artists lookup failed: the run stopped before looking names up. */
const seedsDown = (over: Partial<RunTallies> = {}): RunTallies => ({ ...NO_TALLIES, seeds: 3, seedsFailed: 3, ...over })
const cold = (over: Partial<RunTallies> = {}) => empty({ coldStart: true, ...over })
/** `waiting`: unrated cards are waiting in the queue to keep (a list of only rated cards has none). */
const step = (runs: RunTallies[], keepQueue = false, waiting = keepQueue) => nextStep(runs, { keepQueue, waiting })

describe("nextStep: the soften cascade", () => {
  it("a run that wrote or re-queued is never an outage, whatever failed on the way (a replacing build has set the old queue aside)", () => {
    // A cold start whose own names all failed getInfo, rescued by its top-up's names.
    expect(step([seedsDown(), cold({ found: 0, lookupsFailed: 10, lookups: 10, confirmed: 3, written: 3 })])).toBe("done")
    expect(step([cold({ found: 0, lookupsFailed: 10, lookups: 10, confirmed: 3, written: 3 })])).toBe("done")
    expect(step([empty({ previewsFailed: 5, requeued: 2 })])).toBe("done")
    // The first names all failing is not "all failed" once the top-up's names reached the pick.
    const rescued = empty({ found: 0, lookupsFailed: 30, lookups: 30 })
    expect(step([rescued])).toBe("soften")
    expect(step([rescued, rescued], true)).toBe("cold start")
  })

  it("a run that wrote, only re-queued, or whose write failed is done: never softened (#175 R7)", () => {
    expect(step([empty({ confirmed: 5, written: 5 })])).toBe("done")
    expect(step([empty({ confirmed: 3, requeued: 3 })])).toBe("done")
    expect(step([empty({ confirmed: 5, writeFailed: true })])).toBe("done")
  })

  it("an empty run softens, then falls back to the cold start, and the cold start ends it", () => {
    expect(step([empty()])).toBe("soften")
    expect(step([empty(), empty()])).toBe("cold start")
    expect(step([empty(), empty(), cold()])).toBe("done")
    expect(step([empty(), empty(), cold({ confirmed: 5, written: 5 })])).toBe("done")
  })

  it("seeds whose lookups all failed are not run again: straight on to the cold start", () => {
    expect(step([seedsDown()])).toBe("cold start")
    // Names came back, but not one could be looked up and lookups threw: the same.
    expect(step([empty({ found: 0, lookupsFailed: 15, picked: 0, previews: 0 })])).toBe("cold start")
    // All misses is not a failure: it softens. Nor are some lookups failing while others found artists.
    expect(step([empty({ found: 0, picked: 0, previews: 0 })])).toBe("soften")
    expect(step([empty({ lookupsFailed: 4 })])).toBe("soften")
    expect(step([empty(), empty(), cold({ lookupsFailed: 4 })])).toBe("done")
  })

  it("tier 1 confirming nothing while at least half its preview lookups failed is an outage, not a reason to soften", () => {
    expect(step([empty({ previewsFailed: 3 })])).toBe("outage")
    expect(step([empty({ previewsFailed: 2, previews: 4 })])).toBe("outage")
    // One stray error among real "no tracks" answers still softens.
    expect(step([empty({ previewsFailed: 1 })])).toBe("soften")
    // A run that confirmed some is not down, whatever failed.
    expect(step([empty({ previewsFailed: 4, confirmed: 1, written: 1 })])).toBe("done")
  })

  it("the cold start getting no similar artists, or not one name looked up, is an outage; the user's own run is not", () => {
    expect(step([cold({ names: 0, lookups: 0, found: 0, picked: 0, previews: 0 })])).toBe("outage")
    expect(step([seedsDown(), cold({ seedsFailed: 3, names: 0, lookups: 0, found: 0, picked: 0, previews: 0 })])).toBe("outage")
    expect(step([seedsDown(), cold({ found: 0, lookupsFailed: 15, picked: 0, previews: 0 })])).toBe("outage")
    expect(step([cold({ found: 0, lookupsFailed: 15, picked: 0, previews: 0 })])).toBe("outage")
    // One throw among misses is not Last.fm down, for the cold start either.
    expect(step([cold({ found: 0, lookupsFailed: 1, picked: 0, previews: 0 })])).toBe("done")
    expect(step([empty({ names: 0, lookups: 0, found: 0, picked: 0, previews: 0 })])).toBe("soften")
  })

  it("an empty cold start after the user's own lookups failed is an outage, unless it found names and kept every one out (#352, #349)", () => {
    expect(step([seedsDown(), cold()])).toBe("outage")
    expect(step([seedsDown(), cold({ picked: 0, previews: 0 })])).toBe("done")
    // After an ordinary empty run it is "nothing fits".
    expect(step([empty(), empty(), cold()])).toBe("done")
    // The cold start on its own (nothing to start from) ends with itself.
    expect(step([cold()])).toBe("done")
  })
})

describe("nextStep: a queue to keep (#349)", () => {
  it("with a queue to keep, the cold start is withheld when the user's own lookups failed; without one it runs", () => {
    expect(step([seedsDown()], true)).toBe("withhold")
    expect(step([seedsDown()], false)).toBe("cold start")
  })

  it("an ordinary empty build over a queue to keep still falls back to the cold start", () => {
    expect(step([empty(), empty()], true)).toBe("cold start")
    expect(step([keptOut(), keptOut()], true)).toBe("cold start")
  })

  it("with a queue to keep, failures that explain the empty run withhold the cold start: nothing found, at least half the lookups failed", () => {
    const partly = (o: Partial<RunTallies> = {}) => ({ ...NO_TALLIES, seeds: 4, seedsFailed: 2, ...o })
    expect(step([partly()], true)).toBe("soften")
    expect(step([partly(), partly()], true)).toBe("withhold")
    expect(step([empty(), keptOut({ found: 0, lookupsFailed: 15, lookups: 30 })], true)).toBe("withhold")
    expect(step([partly(), partly()], false)).toBe("cold start")
  })

  it("one throw among misses is not 'every lookup failed': the run softens, and a queue to keep is not withheld over it", () => {
    const misses = empty({ lookups: 10, found: 0, lookupsFailed: 1, picked: 0, previews: 0 })
    expect(step([misses], true)).toBe("soften")
    expect(step([misses, misses], true)).toBe("keep")
  })

  it("a lesser failure is no outage, and keeps a queue the person has rather than a generic cold start; without one the cold start runs", () => {
    const blips: [string, RunTallies][] = [
      ["a starting artist's lookup failed; the others' names were all known", seedsDown({ seedsFailed: 1, names: 6 })],
      ["40% of the starting artists failed; the rest gave only known names", seedsDown({ seeds: 5, seedsFailed: 2, names: 6 })],
      ["a starting artist's lookup failed; the others had no similar artists", seedsDown({ seedsFailed: 1 })],
      ["one getInfo failed; the gate kept out what the others found", keptOut({ lookupsFailed: 1 })],
      ["40% of getInfo threw; the gate kept out the rest", keptOut({ lookupsFailed: 12, found: 10 })],
      ["most getInfo threw; the gate kept out what was found", keptOut({ lookupsFailed: 20 })],
      ["one getInfo failed among 30 names; the rest were misses", keptOut({ found: 0, lookupsFailed: 1, lookups: 30 })],
    ]
    for (const [why, run] of blips) {
      expect([why, step([run, run], true)]).toEqual([why, "keep"])
      expect([why, step([run, run], false)]).toEqual([why, "cold start"])
      expect([why, isOutage(step([run, run], true))]).toEqual([why, false])
    }
    // A queue with no unrated card waiting (every listed card rated) is not kept unchanged: the cold start runs.
    for (const [why, run] of blips) expect([why, step([run, run], true, false)]).toEqual([why, "cold start"])
    // Failures that explain the empty run still withhold it, as an outage (the weekly job tries again).
    expect(step([seedsDown(), cold()], true, false)).toBe("outage")
    expect(step([empty(), keptOut({ found: 0, lookupsFailed: 15, lookups: 30 })], true, false)).toBe("withhold")
    // No failure at all: an ordinary empty build, so the cold start runs over the queue as before.
    expect(step([keptOut(), keptOut()], true)).toBe("cold start")
  })

  it("no starting artists: every genre tag failing withholds the cold start over a queue to keep; some failing keeps the queue", () => {
    expect(nextStep([], { keepQueue: true, tags: { asked: 2, failed: 2 } })).toBe("withhold")
    expect(nextStep([], { keepQueue: false, tags: { asked: 2, failed: 2 } })).toBe("cold start")
    expect(nextStep([], { keepQueue: true, waiting: true, tags: { asked: 2, failed: 1 } })).toBe("keep")
    expect(nextStep([], { keepQueue: true, waiting: false, tags: { asked: 2, failed: 1 } })).toBe("cold start")
    expect(nextStep([], { keepQueue: false, tags: { asked: 2, failed: 1 } })).toBe("cold start")
    expect(nextStep([], { keepQueue: true, tags: { asked: 0, failed: 0 } })).toBe("cold start")
    expect(nextStep([], { keepQueue: true })).toBe("cold start")
  })
})

describe("the final verdict", () => {
  it("withhold and outage are outages; done and keep are not", () => {
    expect([isOutage("withhold"), isOutage("outage"), isOutage("done"), isOutage("keep")]).toEqual([true, true, false, false])
  })

  it("the weekly job: fresh if replaced; an outage, a failed background half or a deadline cut is down; else thin", () => {
    const base = { outage: false, failed: false, cut: false, fresh: false }
    expect(weeklyOutcome({ ...base, fresh: true, cut: true })).toBe("fresh")
    expect(weeklyOutcome({ ...base, outage: true })).toBe("down")
    expect(weeklyOutcome({ ...base, failed: true })).toBe("down")
    expect(weeklyOutcome({ ...base, cut: true })).toBe("down")
    expect(weeklyOutcome(base)).toBe("thin")
  })
})
