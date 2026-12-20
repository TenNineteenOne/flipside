/**
 * "Less like this" (#247): artists similar to ones the user passed on score lower, so they show up less often.
 * Similar = on Last.fm's similar list of the passed artist. Never a block, and genre plays no part.
 */
import type { SupabaseClient } from "@supabase/supabase-js"
import { artistNameKey } from "@/lib/artist-identity/name-key"
import { lastfm } from "@/lib/lastfm"
import { readAllRows, type PreloadedRows } from "./exclusions"

/** Artist name → the share of its score to take off, 0 to 0.65. */
export type PassCut = (name: string) => number

const DAY_MS = 24 * 60 * 60 * 1000
const FULL_DAYS = 30
const FADE_DAYS = 90
/** Bounds the Last.fm lookups: this many passes, and this many likes. */
const MAX_ARTISTS = 20
/** Cut for resembling 0, 1, 2, and 3 or more passed artists. */
const CUTS = [0, 0.3, 0.5, 0.65]

/** A faded pass weighs half, so weights fall between the steps. */
export function cutFor(weight: number): number {
  const w = Math.min(weight, CUTS.length - 1)
  const lo = Math.floor(w)
  return CUTS[lo] + (w - lo) * ((CUTS[lo + 1] ?? CUTS[lo]) - CUTS[lo])
}

/** Always lowers: scores of famous artists can be below zero, where a plain multiply would raise them. */
export const withCut = (score: number, cut = 0): number => score - Math.abs(score) * cut

/** Never rejects: without its data the Feed is built as if nothing was passed. */
export async function loadPassCut(
  supabase: Pick<SupabaseClient, "from">,
  userId: string,
  rows: Pick<PreloadedRows, "thumbsDown" | "thumbsUp">,
  now: Date = new Date(),
): Promise<PassCut> {
  try {
    const passedIds = ((await rows.thumbsDown)?.data ?? []).map((r) => r.artist_id)
    if (passedIds.length === 0) return () => 0

    // When each verdict was given: `seen_at`, as on History. `feedback.created_at` keeps the date of the
    // first verdict ever, also after an Undo or a Like turned into a pass.
    const { data: seen } = await readAllRows<{ id: string; artist_id: string; seen_at: string }>(() =>
      supabase
        .from("recommendation_cache")
        .select("id, artist_id, seen_at")
        .eq("user_id", userId)
        .gte("seen_at", new Date(now.getTime() - FADE_DAYS * DAY_MS).toISOString()),
    )
    const at = new Map(seen.map((r) => [r.artist_id, new Date(r.seen_at).getTime()]))
    const newestFirst = (a: string, b: string) => (at.get(b) ?? 0) - (at.get(a) ?? 0)

    const passed = passedIds.filter((id) => at.has(id)).sort(newestFirst).slice(0, MAX_ARTISTS)
    if (passed.length === 0) return () => 0
    const liked = ((await rows.thumbsUp)?.data ?? []).map((r) => r.artist_id).sort(newestFirst).slice(0, MAX_ARTISTS)

    const { data: artists, error } = await supabase.from("artists").select("id, name").in("id", [...passed, ...liked])
    if (error) throw new Error(error.message)
    const names = new Map((artists ?? []).map((a) => [a.id as string, a.name as string]))
    await lastfm.prefetch("similar", [...names.values()])
    const similarKeys = async (id: string) => {
      const name = names.get(id)
      return new Set(name ? (await lastfm.similarArtists(name)).map((s) => artistNameKey(s.name)) : [])
    }
    const [passedLists, likedLists] = await Promise.all([
      Promise.all(passed.map(similarKeys)),
      Promise.all(liked.map(similarKeys)),
    ])

    const weights = new Map<string, number>()
    passedLists.forEach((keys, i) => {
      const weight = now.getTime() - at.get(passed[i])! <= FULL_DAYS * DAY_MS ? 1 : 0.5
      for (const key of keys) weights.set(key, (weights.get(key) ?? 0) + weight)
    })
    const nearLiked = new Set(likedLists.flatMap((keys) => [...keys]))
    console.log(`[engine] pass-cut userId=${userId} passed=${passed.length} liked=${liked.length} similar=${weights.size}`)

    return (name) => {
      const key = artistNameKey(name)
      const cut = cutFor(weights.get(key) ?? 0)
      return nearLiked.has(key) ? cut / 2 : cut
    }
  } catch (err) {
    console.error(`[engine] pass_cut_fail userId=${userId} err=${err instanceof Error ? err.message : err}`)
    return () => 0
  }
}
