/** Pulls a connected source's listening history: at connect, on "Sync now", and weekly from the nightly cron. */
import { after } from "next/server"
import { claimCooldown } from "@/lib/cooldown"
import { decryptUsername } from "@/lib/crypto/username"
import { resolveListens, saveListens, type ListenSource } from "@/lib/history/ingest"
import { fetchLastfmPlays } from "@/lib/history/lastfm"
import { fetchStatsFmPlays } from "@/lib/history/statsfm"
import { likedArtists, pickerTags, type SourcePlays, type StoredTaste } from "@/lib/history/taste"
import { RecentPlaysError, SourceError, type SourceErrorCode, type SourceStatus } from "@/lib/history/source-status"
import { lastfm } from "@/lib/lastfm"
import { withinBudget } from "@/lib/within-budget"
import type { createServiceClient } from "@/lib/supabase/server"

type SupabaseClient = ReturnType<typeof createServiceClient>

/** The seam: one adapter per source, each answering the user's artists with their plays. */
const READERS: Record<ListenSource, (username: string) => Promise<SourcePlays[]>> = {
  lastfm: (username) => fetchLastfmPlays(username),
  statsfm: (username) => fetchStatsFmPlays(username),
}

/** Shortest wait between two pulls of one source. */
const PULL_COOLDOWN_MS = 15 * 60_000
/** Shortest gap between two pulls started by saving a username. */
const CONNECT_COOLDOWN_MS = 15_000
/** The slow half of a connect pull shares the Last.fm limit with the first Feed, which is being built right now. */
const FINISH_DELAY_MS = 20_000
/** How long saving a username waits for its history, so the first Feed (requested right after) can use it. Usually about a second. */
const PULL_WAIT_MS = 8000
const FAILED_PULL_WAIT_MS = 60_000
const REFRESH_AFTER_MS = 6.5 * 86_400_000 // half a day short, so it is due on the seventh night
/** Pulls per night; a pull is a few requests plus up to a few hundred cached Last.fm lookups. */
const REFRESH_PER_NIGHT = 10
/** Favourites whose genres are looked up when the source gives none. */
const GENRE_LOOKUPS = 100

interface PullResult extends SourceStatus {
  /** The slow half (missing genres, artist ids). Never throws. */
  finish: () => Promise<void>
}

/** What started a pull: a username saved in Settings, "Sync now", or the nightly refresh. */
export type PullTrigger = "connect" | "sync" | "nightly"

/**
 * A pull's status, or why none ran: "cooling" (one ran too recently), "unreadable" (no username, or its key is
 * gone), "pending" (connect only: still running when the answer had to go).
 */
export type PullOutcome = SourceStatus | "cooling" | "unreadable" | "pending"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Pull `source` for `userId`, whose stored (encrypted) username is `stored`. The one entry for every trigger: it
 * decrypts, claims the cooldown and schedules the slow half.
 *  - connect: a 15 s cooldown; a pull refused by it runs once the gap has passed, unless the name changed again.
 *    Waits up to 8 s for the answer; the slow half runs 20 s later, after the response.
 *  - sync: a 15 min cooldown; the slow half runs after the response.
 *  - nightly: a 15 min cooldown; waits for the slow half.
 */
export async function pullHistory(
  supabase: SupabaseClient,
  userId: string,
  source: ListenSource,
  stored: string | null,
  trigger: PullTrigger,
): Promise<PullOutcome> {
  let username: string | null
  try {
    username = decryptUsername(stored)
  } catch (err) {
    console.error(`[history] decrypt failed source=${source} userId=${userId} trigger=${trigger} err="${err instanceof Error ? err.message : err}"`)
    return "unreadable"
  }
  if (!username || !stored) return "unreadable"
  const claim = () => claimCooldown(supabase, userId, `last_accumulated_${source}_at`, trigger === "connect" ? CONNECT_COOLDOWN_MS : PULL_COOLDOWN_MS)
  if ((await claim()) === "cooling") {
    if (trigger === "connect") {
      // A quick correction: pull once the gap has passed, unless the name changed again.
      after(async () => {
        await sleep(CONNECT_COOLDOWN_MS)
        const { data } = await supabase.from("users").select("id").eq("id", userId).eq(`${source}_username`, stored).maybeSingle()
        if (!data || (await claim()) === "cooling") return
        await (await pull(supabase, userId, source, username, stored)).finish()
      })
    }
    return "cooling"
  }
  if (trigger === "nightly") {
    const { finish, ...status } = await pull(supabase, userId, source, username, stored)
    await finish()
    return status
  }
  if (trigger === "sync") {
    const { finish, ...status } = await pull(supabase, userId, source, username, stored)
    if (status.at && !status.error) after(finish)
    return status
  }
  const pulling = pull(supabase, userId, source, username, stored)
  after(async () => {
    const { finish } = await pulling
    await sleep(FINISH_DELAY_MS)
    await finish()
  })
  const pulled = await withinBudget(pulling, PULL_WAIT_MS)
  if (!pulled) return "pending"
  return { at: pulled.at, count: pulled.count, error: pulled.error }
}

/**
 * Fetch and store what the user likes. Takes one round of requests (~0.5 s)
 * and saves the artists the user knows, which the next Feed must skip; `finish` does the rest.
 * `stored` is the encrypted username this pull is for: every write checks it, so a pull that ends
 * after the user changed their name writes nothing.
 * A failed pull keeps the last good favourites, records why, and shortens the cooldown to a minute.
 */
async function pull(
  supabase: SupabaseClient,
  userId: string,
  source: ListenSource,
  username: string,
  stored: string,
): Promise<PullResult> {
  const column = `${source}_taste`
  /** False: the username changed since, and nothing was written. */
  const save = async (patch: Record<string, unknown>): Promise<boolean> => {
    const { data, error } = await supabase.from("users").update(patch).eq("id", userId).eq(`${source}_username`, stored).select("id")
    if (error) throw new Error(error.message)
    return (data?.length ?? 0) > 0
  }

  let tasteSaved = false
  try {
    const plays = await READERS[source](username)
    if (plays.length === 0) throw new SourceError("empty", "no plays")
    const taste: StoredTaste = { at: new Date().toISOString(), count: plays.length, liked: likedArtists(plays) }
    if (!(await save({ [column]: taste }))) {
      console.log(`[history] pull dropped, username changed source=${source} userId=${userId}`)
      return { at: null, count: 0, finish: async () => {} }
    }
    tasteSaved = true
    // Our own database failing is not the source being down: say so (#352).
    await saveListens(supabase, userId, source, plays).catch((e: Error) => { throw new SourceError("storage", e.message) })
    console.log(`[history] pulled source=${source} userId=${userId} artists=${plays.length} liked=${taste.liked.length}`)
    return { at: taste.at, count: taste.count, finish: () => finishPull(supabase, userId, source, taste, (t) => save({ [column]: t })) }
  } catch (err) {
    const error: SourceErrorCode = err instanceof SourceError ? err.code : "unavailable"
    console.error(`[history] pull failed source=${source} userId=${userId} code=${error} err="${err instanceof Error ? err.message : err}"`)
    // Favourites in, known artists not: no date, so the nightly refresh tries again.
    const { data, error: readError } = await supabase.from("users").select(column).eq("id", userId).maybeSingle()
    const old = (data as Record<string, StoredTaste | null> | null)?.[column]
    // Lifetime favourites are a stand-in until a pull says what they play now; known artists count either way.
    const partial = err instanceof RecentPlaysError ? err.plays : []
    const liked = old?.liked?.length ? old.liked : likedArtists(partial)
    const taste: StoredTaste = { at: (!tasteSaved && old?.at) || null, count: old?.count || partial.length, liked, error }
    const current = await save({
      // Unread favourites must not be overwritten with none.
      ...(readError ? {} : { [column]: taste }),
      [`last_accumulated_${source}_at`]: new Date(Date.now() - PULL_COOLDOWN_MS + FAILED_PULL_WAIT_MS).toISOString(),
    }).catch((e: Error) => {
      console.error(`[history] status save failed source=${source} err="${e.message}"`)
      return false
    })
    if (current && partial.length > 0) {
      await saveListens(supabase, userId, source, partial)
        .catch((e: Error) => console.error(`[history] known artists save failed source=${source} err="${e.message}"`))
    }
    return { at: taste.at, count: taste.count, error, finish: async () => {} }
  }
}

async function finishPull(
  supabase: SupabaseClient,
  userId: string,
  source: ListenSource,
  taste: StoredTaste,
  save: (t: StoredTaste) => Promise<boolean>,
): Promise<void> {
  try {
    // Genres first: the next Feed uses them, and the ids can take minutes.
    const missing = taste.liked.filter((a) => a.genres.length === 0).sort((a, b) => b.score - a.score || b.plays - a.plays).slice(0, GENRE_LOOKUPS)
    if (missing.length > 0) {
      let failed = 0
      // One cache SELECT for all of them, not one each beside the Feed build.
      await lastfm.prefetch("getInfo", missing.map((a) => a.name))
      await Promise.all(missing.map(async (a) => {
        const info = await lastfm.artistInfo(a.name).catch(() => { failed++; return null })
        a.genres = pickerTags(info?.genres ?? [])
      }))
      // They are saved without genres until the next pull looks them up again (#284).
      if (failed > 0) console.error(`[history] genre lookups failed source=${source} userId=${userId} n=${failed}/${missing.length}`)
    }
    // Also the check that the username is still the one this pull was for.
    if (!(await save(taste))) return
    await resolveListens(supabase, userId)
  } catch (err) {
    console.error(`[history] finish failed source=${source} userId=${userId} err="${err instanceof Error ? err.message : err}"`)
  }
}

/** Nightly: re-pull the sources whose last good pull is over a week old (or has no scores yet), oldest first. Returns how many ran. */
export async function refreshStaleHistories(supabase: SupabaseClient, stopAt: number): Promise<number> {
  // shortcut: reads every connected user's favourites (PostgREST caps it at 1000 users); move the filter into SQL past a few hundred.
  const { data, error } = await supabase
    .from("users")
    .select("id, lastfm_username, statsfm_username, lastfm_taste, statsfm_taste")
    .or("lastfm_username.not.is.null,statsfm_username.not.is.null")
  if (error) {
    console.error(`[history] refresh read failed err="${error.message}"`)
    return 0
  }
  const cutoff = new Date(Date.now() - REFRESH_AFTER_MS).toISOString()
  const due = (data ?? [])
    .flatMap((u) => (["lastfm", "statsfm"] as const).map((source) => ({
      id: u.id as string,
      source,
      stored: u[`${source}_username`] as string | null,
      taste: u[`${source}_taste`] as StoredTaste | null,
    })))
    .filter((d) => d.stored && ((d.taste?.at ?? "") < cutoff || d.taste?.liked?.some((a) => a.score === undefined)))
    // A source that keeps failing goes last, so it can't use up every night's turns.
    .sort((a, b) => Number(!!a.taste?.error) - Number(!!b.taste?.error) || (a.taste?.at ?? "").localeCompare(b.taste?.at ?? ""))

  let ran = 0
  for (const { id, source, stored } of due) {
    if (ran >= REFRESH_PER_NIGHT || Date.now() > stopAt) break
    if (typeof (await pullHistory(supabase, id, source, stored, "nightly")) !== "string") ran++
  }
  return ran
}
