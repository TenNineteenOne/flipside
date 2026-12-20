import { FEED_PLAY_THRESHOLD } from "@/lib/recommendation/types"

/** The most artists either source returns in one request of ours. */
export const PAGE_SIZE = 500
/** Later pages load this many at a time. */
const BATCH = 4
const MAX_BATCHES = 5
/** No new batch after this: connecting waits about 8 s for the history before the first Feed. */
const STOP_AFTER_MS = 4_000

/**
 * Every artist the Feed counts as known, from a most-played-first list: pages until plays drop to
 * FEED_PLAY_THRESHOLD, since rarer artists may be recommended anyway. The first page must load; a later
 * one that fails is left out and ends the list, and the next pull tries again.
 */
export async function knownArtistPages<T>(read: (page: number) => Promise<T[]>, plays: (item: T) => number): Promise<T[]> {
  const started = Date.now()
  const more = (page: T[]) => page.length >= PAGE_SIZE && plays(page[page.length - 1]) > FEED_PLAY_THRESHOLD
  const all = [...(await read(0))]
  let next = more(all)
  for (let b = 0; next && b < MAX_BATCHES && Date.now() - started < STOP_AFTER_MS; b++) {
    const pages = await Promise.all(Array.from({ length: BATCH }, (_, i) => {
      const n = 1 + b * BATCH + i
      return read(n).catch((err): T[] => {
        console.error(`[history] artist page ${n + 1} failed: ${err instanceof Error ? err.message : err}`)
        return []
      })
    }))
    all.push(...pages.flat())
    next = pages.every(more)
  }
  return all
}
