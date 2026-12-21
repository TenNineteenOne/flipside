/**
 * Nightly preview warm-up (#280): confirm previews for recently minted artists
 * that have no artist_tracks_cache row, so a Feed run mostly hits the cache
 * instead of a rate-limited live lookup.
 */
import type { SupabaseClient } from "@supabase/supabase-js"
import { confirmPlayableTracks, UNSURE, type ConfirmOutcome, type PreviewAnswer } from "./confirm-previews"
import { PreviewStore } from "./preview-store"

const PAGE = 500
const WINDOW_MS = 14 * 86_400_000
/**
 * This many UNSURE answers in a row (iTunes found nothing and Deezer did not answer) mean Deezer is
 * down: the pass stops, so names stuck in that state at the head of the newest-first list cannot use up
 * every night while others wait. They get their answer on the first night Deezer is up.
 */
const DEEZER_DOWN_AFTER = 5

export interface WarmOpts {
  /** Preview lookup (iTunes first, Deezer fallback). */
  search: (name: string) => Promise<PreviewAnswer>
  /** No new lookup starts after this epoch ms. */
  deadline: number
  /** Gap between lookups; 4 s keeps iTunes near 15 calls/min. */
  paceMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export interface WarmResult {
  checked: number
  positive: number
  negative: number
  failed: number
}

export async function warmPreviews(supabase: Pick<SupabaseClient, "from">, opts: WarmOpts): Promise<WarmResult> {
  const { search, deadline, paceMs = 4000 } = opts
  const now = opts.now ?? Date.now
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const store = new PreviewStore(supabase)
  const since = new Date(now() - WINDOW_MS).toISOString()
  const r: WarmResult = { checked: 0, positive: 0, negative: 0, failed: 0 }
  let errors = 0
  let unsure = 0 // UNSURE answers in a row
  let deezerDown = false

  // ponytail: skips artists whose negative row merely expired; add them if the nightly pass proves cheap.
  for (let from = 0; now() < deadline && errors < 3 && !deezerDown; from += PAGE) {
    // One collector per page: flushed at the page's end, so an error later loses at most this page.
    const collector = store.collector(true) // names are canonical, but the guard is cheap insurance
    let rows = 0
    let failed = false
    try {
      const { data, error } = await supabase
        .from("artists")
        .select("id, name")
        .gte("created_at", since)
        .order("created_at", { ascending: false })
        .order("id", { ascending: true }) // stable paging when created_at ties
        .range(from, from + PAGE - 1)
      if (error) throw new Error(error.message)
      rows = data?.length ?? 0
      const missing = new Set(await store.withoutRow((data ?? []).map((a) => a.id as string)))
      for (const a of data ?? []) {
        if (!missing.has(a.id as string)) continue
        if (r.checked > 0) await sleep(paceMs)
        if (now() >= deadline) break
        r.checked++
        let outcome: ConfirmOutcome | undefined
        await confirmPlayableTracks(
          { id: a.id as string, name: a.name as string },
          {
            searchItunes: async (name) => {
              const answer = await search(name)
              unsure = answer === UNSURE ? unsure + 1 : 0
              return answer
            },
            onConfirmOutcome: (o) => {
              outcome = o
              collector.onConfirmOutcome(o)
            },
          },
        )
        // No outcome = every source failed: nothing is written, the artist stays unconfirmed.
        if (!outcome) r.failed++
        else if (outcome.definitiveEmpty) r.negative++
        else r.positive++
        if (unsure >= DEEZER_DOWN_AFTER) {
          deezerDown = true
          console.log(`[preview-warm] stopping: ${unsure} lookups in a row had no answer from Deezer`)
          break
        }
      }
    } catch (err) {
      errors++
      failed = true
      console.error("[preview-warm] page fail", err instanceof Error ? err.message : err)
    }
    await collector.flush()
    if (rows < PAGE && !failed) break
  }
  return r
}
