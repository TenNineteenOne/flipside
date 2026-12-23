import { describe, it, expect, beforeEach } from "vitest"
import {
  incStatsfm,
  incItunes,
  incDeezer,
  incLastfmSimilar,
  incLastfmGetInfo,
  incLastfmTag,
  incLastfmSearch,
  incLastfmUser,
  snapshotCalls,
  resetCalls,
  newCallCounts,
  withCallCounts,
} from "@/lib/metrics/api-call-counter"

/** The all-zero Last.fm sub-snapshot, for concise expectations. */
const ZERO_LASTFM = { similar: 0, getInfo: 0, tag: 0, search: 0, user: 0, total: 0 }

describe("api-call-counter", () => {
  beforeEach(() => {
    resetCalls()
  })

  it("starts at zero after reset", () => {
    expect(snapshotCalls()).toEqual({ itunes: 0, deezer: 0, statsfm: 0, lastfm: ZERO_LASTFM })
  })

  it("resetCalls zeroes every counter", () => {
    incItunes()
    incLastfmSimilar()
    incLastfmGetInfo()
    incLastfmTag()
    incLastfmSearch()
    incLastfmUser()
    resetCalls()
    expect(snapshotCalls()).toEqual({ itunes: 0, deezer: 0, statsfm: 0, lastfm: ZERO_LASTFM })
  })

  it("incItunes increments only the iTunes counter", () => {
    incItunes()
    incItunes()
    expect(snapshotCalls()).toEqual({ itunes: 2, deezer: 0, statsfm: 0, lastfm: ZERO_LASTFM })
  })

  it("incDeezer increments only the Deezer counter", () => {
    incDeezer()
    expect(snapshotCalls()).toEqual({ itunes: 0, deezer: 1, statsfm: 0, lastfm: ZERO_LASTFM })
  })

  it("incStatsfm increments only the stats.fm counter", () => {
    incStatsfm()
    expect(snapshotCalls()).toEqual({ itunes: 0, deezer: 0, statsfm: 1, lastfm: ZERO_LASTFM })
  })

  it("each Last.fm endpoint increments only its own counter", () => {
    incLastfmSimilar()
    expect(snapshotCalls().lastfm).toEqual({ similar: 1, getInfo: 0, tag: 0, search: 0, user: 0, total: 1 })

    resetCalls()
    incLastfmGetInfo()
    expect(snapshotCalls().lastfm).toEqual({ similar: 0, getInfo: 1, tag: 0, search: 0, user: 0, total: 1 })

    resetCalls()
    incLastfmTag()
    expect(snapshotCalls().lastfm).toEqual({ similar: 0, getInfo: 0, tag: 1, search: 0, user: 0, total: 1 })

    resetCalls()
    incLastfmSearch()
    expect(snapshotCalls().lastfm).toEqual({ similar: 0, getInfo: 0, tag: 0, search: 1, user: 0, total: 1 })

    resetCalls()
    incLastfmUser()
    expect(snapshotCalls().lastfm).toEqual({ similar: 0, getInfo: 0, tag: 0, search: 0, user: 1, total: 1 })
  })

  it("lastfm.total is the sum across all four endpoints", () => {
    incLastfmSimilar()
    incLastfmSimilar()
    incLastfmGetInfo()
    incLastfmTag()
    incLastfmTag()
    incLastfmTag()
    incLastfmSearch()
    expect(snapshotCalls().lastfm).toEqual({ similar: 2, getInfo: 1, tag: 3, search: 1, user: 0, total: 7 })
  })

  it("Last.fm counters are independent of iTunes", () => {
    incItunes()
    incLastfmSimilar()
    expect(snapshotCalls()).toEqual({
      itunes: 1,
     
      deezer: 0,
      statsfm: 0,
      lastfm: { similar: 1, getInfo: 0, tag: 0, search: 0, user: 0, total: 1 },
    })
  })

  it("snapshotCalls returns current totals (monotonic)", () => {
    incItunes()
    const snap1 = snapshotCalls()
    incLastfmTag()
    const snap2 = snapshotCalls()
    expect(snap1).toEqual({ itunes: 1, deezer: 0, statsfm: 0, lastfm: ZERO_LASTFM })
    expect(snap2).toEqual({
      itunes: 1,
     
      deezer: 0,
      statsfm: 0,
      lastfm: { similar: 0, getInfo: 0, tag: 1, search: 0, user: 0, total: 1 },
    })
  })

  it("counts overlapping builds separately, through awaits and the work each one starts", async () => {
    const a = newCallCounts()
    const b = newCallCounts()
    const tick = () => new Promise((r) => setTimeout(r, 1))
    let background: Promise<void> | undefined
    await Promise.all([
      withCallCounts(a, async () => {
        incItunes()
        await tick()
        incLastfmGetInfo()
        background = tick().then(() => incDeezer()) // still running when the build returns
      }),
      withCallCounts(b, async () => {
        await tick()
        incItunes()
        incItunes()
      }),
    ])
    await background
    expect(snapshotCalls(a)).toEqual({ itunes: 1, deezer: 1, statsfm: 0, lastfm: { ...ZERO_LASTFM, getInfo: 1, total: 1 } })
    expect(snapshotCalls(b)).toEqual({ itunes: 2, deezer: 0, statsfm: 0, lastfm: ZERO_LASTFM })
    expect(snapshotCalls()).toEqual({ itunes: 0, deezer: 0, statsfm: 0, lastfm: ZERO_LASTFM }) // nothing leaked outside
  })
})
