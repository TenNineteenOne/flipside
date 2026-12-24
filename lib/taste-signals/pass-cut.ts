/**
 * "Less like this" (#247): artists similar to ones the user passed on score lower, so they show up less often.
 * Similar = on Last.fm's similar list of the passed artist. Never a block, and genre plays no part.
 * Also similar to a liked or saved artist: the cut is halved.
 */
import type { createServiceClient } from "@/lib/supabase/server"
import { artistNameKey } from "@/lib/artist-identity/name-key"
import { lastfm } from "@/lib/lastfm"
import { withinBudget } from "@/lib/within-budget"
import { FeedQueue } from "@/lib/feed-queue"
import type { PreloadedRows } from "./gate"
import { isPassed } from "./start"

/** Artist name → the share of its score to take off, 0 to 0.65. */
export type PassCut = (name: string) => number

const DAY_MS = 24 * 60 * 60 * 1000
const FULL_DAYS = 30
const FADE_DAYS = 90
/** Newest passes, and likes and saves together, looked up: bounds the Last.fm calls. */
const MAX_PASSED = 20
const MAX_LIKED = 10
/** Newest likes and saves whose names are read, so a few that name a passed artist can be dropped without a second read. */
const LIKED_READ = 3 * MAX_LIKED
/** Lists that take longer are left out of this build. */
const LOOKUP_BUDGET_MS = 1500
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

/** The score before `withCut`. */
export const withoutCut = (score: number, cut = 0): number => score / (score > 0 ? 1 - cut : 1 + cut)

/** Never rejects: without its data the Feed is built as if nothing was passed. */
export async function loadPassCut(
  supabase: ReturnType<typeof createServiceClient>,
  userId: string,
  rows: Pick<PreloadedRows, "thumbsDown" | "thumbsUp" | "saved">,
  now: Date = new Date(),
  /** Name keys of every passed artist (`Start.passed`), for T17. Those looked up below count too. */
  startPassed: PromiseLike<ReadonlySet<string>> = Promise.resolve(new Set<string>()),
): Promise<PassCut> {
  try {
    const passes = (await rows.thumbsDown)?.data ?? []
    if (passes.length === 0) return () => 0
    // A save counts as a like (#245, T2 #313), dated like one: `seen_at` below, else its own `created_at`.
    const likes = (await rows.thumbsUp)?.data ?? []
    const saves = (await rows.saved)?.data ?? []

    // When each verdict was given: `seen_at`, as on History. `feedback.created_at` keeps the date of the
    // first verdict ever, also after an Undo or a Like turned into a pass, so it only fills in for a missing row.
    const { data: seen } = await new FeedQueue(supabase, userId).met(new Date(now.getTime() - FADE_DAYS * DAY_MS))
    const at = new Map<string, number>()
    const created = (r: { created_at?: string }) => (r.created_at ? new Date(r.created_at).getTime() : 0)
    for (const r of [...passes, ...likes]) at.set(r.artist_id, created(r))
    // A like and a save of one artist: the newer date. A passed artist keeps its pass's date.
    const passedAny = new Set(passes.map((r) => r.artist_id))
    for (const r of saves) if (!passedAny.has(r.artist_id)) at.set(r.artist_id, Math.max(at.get(r.artist_id) ?? 0, created(r)))
    for (const r of seen) at.set(r.artist_id, new Date(r.seen_at).getTime())
    const ageDays = (id: string) => (now.getTime() - (at.get(id) ?? 0)) / DAY_MS
    const newestFirst = (a: string, b: string) => (at.get(b) ?? 0) - (at.get(a) ?? 0)

    const passed = passes.map((r) => r.artist_id).filter((id) => ageDays(id) <= FADE_DAYS).sort(newestFirst).slice(0, MAX_PASSED)
    if (passed.length === 0) return () => 0
    // A saved artist passed on later is a pass, not a like (as in the start): it must not halve its own cut.
    const likedAny = [...new Set([...likes, ...saves].map((r) => r.artist_id))].filter((id) => !passedAny.has(id)).sort(newestFirst)

    // shortcut: past LIKED_READ newest likes nothing is read, so if most of them name a passed artist fewer than 10 are looked up; read on if that shows up.
    const { data: artists, error } = await supabase.from("artists").select("id, name").in("id", [...passed, ...likedAny.slice(0, LIKED_READ)])
    if (error) throw new Error(error.message)
    const names = new Map((artists ?? []).filter((a) => a.name).map((a) => [a.id as string, a.name as string]))
    // By name too, as in the start (T17, #313): another spelling of a passed artist, or a credit one leads, is no like.
    const passedKeys = new Set([...(await startPassed), ...passed.flatMap((id) => (names.has(id) ? [artistNameKey(names.get(id)!)] : []))])
    const liked = likedAny.filter((id) => names.has(id) && !isPassed(passedKeys, names.get(id)!)).slice(0, MAX_LIKED)
    await lastfm.prefetch("similar", [...passed, ...liked].flatMap((id) => names.get(id) ?? []))
    const similarKeys = async (id: string) => {
      const name = names.get(id)
      // A failed list is left out like a slow one, instead of failing the whole cut (#349).
      const similar = name ? await withinBudget(lastfm.similarArtists(name).catch(() => undefined), LOOKUP_BUDGET_MS) : []
      return new Set((similar ?? []).map((s) => artistNameKey(s.name)))
    }
    const [passedLists, likedLists] = await Promise.all([
      Promise.all(passed.map(similarKeys)),
      Promise.all(liked.map(similarKeys)),
    ])

    const weights = new Map<string, number>()
    passedLists.forEach((keys, i) => {
      const weight = ageDays(passed[i]) <= FULL_DAYS ? 1 : 0.5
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
