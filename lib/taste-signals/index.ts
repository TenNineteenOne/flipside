/**
 * What one Feed build knows about a person: where it starts, who it may show, and how hard "Less like this" cuts.
 * Terms are in CONTEXT.md. start.ts has the starting artists, gate.ts the hide rules and pass-cut.ts "Less like this";
 * this file has the reads they share. It covers the reads of a build only: the routes write the signals, and the pages read their own columns.
 * Server only.
 *
 * The results recorded in taste-signals.check.ts are the behaviour to keep.
 */
import "server-only"
import type { ListenedGenres } from "@/lib/recommendation/far-picks"
import { readAllRows } from "@/lib/supabase/list-read"
import type { createServiceClient } from "@/lib/supabase/server"
import { loadGate, preloadExclusionRows, type Gate, type GateRun } from "./gate"
import { loadPassCut, type PassCut } from "./pass-cut"
import { readStart, type Start } from "./start"

export type { Pool } from "./gate"
export { ADAPTIVE_BROADEN_THRESHOLD, curatedArtists, seedCapFor } from "./start"

export interface TasteSignals {
  /** Where the build starts. One read, however often it is called. Rejects if any read fails. */
  start(): Promise<Start>
  /** Who this run may show. Rejects if any hide-list read fails. Call it after `start()`, or its reads wait for that. */
  gate(run: Pick<GateRun, "playThreshold" | "starting">): Promise<Gate>
  /** "Less like this" (#247). The first call starts its lookups. Never rejects: a failed read is logged and cuts less or nothing. */
  passCut(): Promise<PassCut>
  /** For the far pool. Rejects if the read fails: a partial list would call genres someone plays "Outside your usual" (#349). */
  touchedGenres(): Promise<ListenedGenres[]>
}

/** Starts the hide-list reads at once. For ONE build and all its softened runs: never keep it longer, or it shows stale taste. */
export function readTasteSignals(supabase: ReturnType<typeof createServiceClient>, userId: string): TasteSignals {
  const rows = preloadExclusionRows(supabase, userId)
  for (const read of Object.values(rows)) void read.catch(() => {}) // a build that fails early never awaits them
  let started: Promise<Start> | undefined
  let cut: Promise<PassCut> | undefined
  const start = () => (started ??= readStart(supabase, userId, rows))
  return {
    start,
    async gate(run) {
      const { picks, favourites, passedFavourites } = await start()
      return loadGate(supabase, userId, { ...run, picks, favourites, passedFavourites }, undefined, rows)
    },
    passCut: () => (cut ??= loadPassCut(supabase, userId, rows, undefined, start().then((s) => s.passed))),
    touchedGenres: () => readTouchedGenres(supabase, userId),
  }
}

/**
 * Listened artists with their genres (via the `artists` roster), for the far pool's touched-anchor and top-anchor
 * guardrails. Throws on a failed read, like the other reads of a build (#249).
 */
async function readTouchedGenres(supabase: ReturnType<typeof createServiceClient>, userId: string): Promise<ListenedGenres[]> {
  type Genres = { genres: string[] | null }
  // Many-to-one embeds come back as an object; the untyped client infers an array.
  const { data, error } = await readAllRows<{ id: string; play_count: number | null; artists: Genres | Genres[] | null }>(() =>
    supabase
      .from("listened_artists")
      .select("id, play_count, artists(genres)")
      .eq("user_id", userId)
      .not("artist_id", "is", null),
  )
  if (error) throw new Error(`listened genres read failed: ${error.message}`)
  return data.map((r) => {
    const a = Array.isArray(r.artists) ? r.artists[0] : r.artists
    return { play_count: r.play_count ?? 0, genres: a?.genres ?? [] }
  })
}
