import { FEED_PLAY_THRESHOLD } from "@/lib/recommendation/types"

/** The most artists either source returns in one request of ours. */
export const PAGE_SIZE = 500
const MAX_PAGES = 20
/** No new page after this: the nightly refresh does several pulls in one run. */
const STOP_AFTER_MS = 15_000

/**
 * Every artist the Feed counts as known, from a most-played-first list: pages until plays drop to
 * FEED_PLAY_THRESHOLD, since rarer artists may be recommended anyway. The first page must load; a later
 * one that fails twice ends the list there, and the next pull tries again.
 */
export async function knownArtistPages<T>(read: (page: number) => Promise<T[]>, plays: (item: T) => number): Promise<T[]> {
  const started = Date.now()
  let page = await read(0)
  const all = [...page]
  for (let n = 1; n < MAX_PAGES && page.length >= PAGE_SIZE && Date.now() - started < STOP_AFTER_MS; n++) {
    if (plays(page[page.length - 1]) <= FEED_PLAY_THRESHOLD) break
    try {
      page = await read(n).catch(() => read(n))
    } catch (err) {
      console.error(`[history] artist page ${n + 1} failed, kept ${all.length}: ${err instanceof Error ? err.message : err}`)
      break
    }
    all.push(...page)
  }
  return all
}
