/**
 * API call instrumentation for iTunes, Deezer, Last.fm and stats.fm.
 *
 * Counts are per build: the generate route runs each build inside
 * `withCallCounts(counts, fn)`, and every call made in that build (and in the
 * async work it starts, its after() continuation included) counts in that
 * build's `counts` only, so overlapping builds no longer mix their numbers.
 * Calls made outside any build (history sync, tests) count in one
 * process-wide set, which `resetCalls()` zeroes. A measurement aid, not
 * business logic.
 *
 * Last.fm counts are split per endpoint (similar / getInfo / tag / search /
 * user) so the gen-timing log shows exactly how many LIVE calls hit each
 * endpoint (#147): cache hits must NOT increment, only the outbound fetch does.
 */
import { AsyncLocalStorage } from "node:async_hooks"

type Key = "itunes" | "deezer" | "statsfm" | "similar" | "getInfo" | "tag" | "search" | "user"
export type CallCounts = Record<Key, number>

export function newCallCounts(): CallCounts {
  return { itunes: 0, deezer: 0, statsfm: 0, similar: 0, getInfo: 0, tag: 0, search: 0, user: 0 }
}

const build = new AsyncLocalStorage<CallCounts>()
const outside = newCallCounts()
const bump = (k: Key) => { (build.getStore() ?? outside)[k]++ }

/** Run `fn` with `counts` as the call counts of everything it does. */
export function withCallCounts<T>(counts: CallCounts, fn: () => T): T {
  return build.run(counts, fn)
}

export const incItunes = (): void => bump("itunes")
export const incDeezer = (): void => bump("deezer")
/** stats.fm top-artist pages (history sync). */
export const incStatsfm = (): void => bump("statsfm")
export const incLastfmSimilar = (): void => bump("similar")
export const incLastfmGetInfo = (): void => bump("getInfo")
export const incLastfmTag = (): void => bump("tag")
export const incLastfmSearch = (): void => bump("search")
/** Last.fm user.* (history sync). */
export const incLastfmUser = (): void => bump("user")

export interface CallSnapshot {
  itunes: number
  deezer: number
  statsfm: number
  lastfm: {
    similar: number
    getInfo: number
    tag: number
    search: number
    user: number
    total: number
  }
}

/** Totals so far of `c` (default: the current build's, else the process-wide set). Never resets. */
export function snapshotCalls(c: CallCounts = build.getStore() ?? outside): CallSnapshot {
  return {
    itunes: c.itunes,
    deezer: c.deezer,
    statsfm: c.statsfm,
    lastfm: {
      similar: c.similar,
      getInfo: c.getInfo,
      tag: c.tag,
      search: c.search,
      user: c.user,
      total: c.similar + c.getInfo + c.tag + c.search + c.user,
    },
  }
}

/** Zero the process-wide set (calls made outside any build). */
export function resetCalls(): void {
  Object.assign(outside, newCallCounts())
}
