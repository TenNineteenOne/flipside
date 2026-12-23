/**
 * Where a Feed build starts: the artists it asks Last.fm about first, shared out over what the person told the app
 * (picks, likes and saves, chosen genres) and their listening history. Terms are in CONTEXT.md, the places table in
 * docs/wiki/generation-engine.md.
 */
import { lastfm } from '@/lib/lastfm'
import type { createServiceClient } from '@/lib/supabase/server'
import { readNameKeys, type PreloadedRows } from './gate'
import coldStartData from '@/data/cold-start-seeds.json'
import { sampleLikes, shuffle, LIKE_SAMPLE_SIZE } from '@/lib/recommendation/window'
import { shareSeedPlaces } from '@/lib/recommendation/seed-places'
import type { TagTallies } from '@/lib/recommendation/build-verdict'
import { artistNameKey, leadArtistName } from '@/lib/artist-identity/name-key'
import { currentFavourites, fillGenres, mergeLiked, sampleHistorySeeds, type StoredTaste } from '@/lib/history/taste'

type SupabaseClient = ReturnType<typeof createServiceClient>

/** Selected genres seeded per build (one Last.fm tag lookup each). */
const GENRE_SEEDS_PER_BUILD = 5
/** User needs this many selected_genres before seed cap widens 10 → 15 and medium adjacency opens up. */
export const ADAPTIVE_BROADEN_THRESHOLD = 10
export const seedCapFor = (userGenres: string[]) => (userGenres.length >= ADAPTIVE_BROADEN_THRESHOLD ? 15 : 10)

export interface Start {
  /** Starting artists, at most `seedCapFor(genres)`. */
  names: string[]
  /** All of them, also those that got no place: never recommended back. */
  picks: string[]
  /** Current and old, minus passed ones: never recommended back, named as "you play" on cards. */
  favourites: string[]
  /** Chosen, topped up from history. */
  genres: string[]
  /** Name keys of the artists passed on: for `curatedArtists`. */
  passed: ReadonlySet<string>
  /** Favourites left out of `favourites` for a pass: the gate still hides them under any spelling (T18, #313). */
  passedFavourites: string[]
  /** The genre tags asked of Last.fm and those that failed: with no `names`, the build verdict reads them (#352). */
  tags: TagTallies
}

/** A credit a passed artist leads ("A B & C" for a passed "A B") is passed too, as in the gate (#290, T4 #313). */
export const isPassed = (passed: ReadonlySet<string>, name: string) => {
  const lead = leadArtistName(name)
  return passed.has(artistNameKey(name)) || (lead !== null && passed.has(artistNameKey(lead)))
}

/** A failed read must fail the build, not pass for "no picks" and give a generic Feed (#249). */
function rowsOrThrow<T>(table: string, { data, error }: { data: T[] | null; error?: { message: string } | null }): T[] {
  if (error) throw new Error(`${table} read failed: ${error.message}`)
  return data ?? []
}

/** Rejects if any read fails. */
export async function readStart(
  supabase: SupabaseClient,
  userId: string,
  /** The build's own reads, shared with the gate. */
  { thumbsUp, thumbsDown, saved }: Pick<PreloadedRows, 'thumbsUp' | 'thumbsDown' | 'saved'>,
): Promise<Start> {
  const [dbSeeds, likedIds, userRow, disliked] = await Promise.all([
    supabase
      .from('seed_artists')
      .select('name, artists(name)') // the roster's name over the copy stored with the pick (lib/seed-picks)
      .eq('user_id', userId)
      .then((res) => rowsOrThrow('seed_artists', res).map((r) => (r.artists as unknown as { name: string } | null)?.name ?? (r.name as string)).filter(Boolean)),

    // Likes and saves are one signal (#245). The full set: sampleLikes()
    // below draws a stable 10 of them within a cache window.
    // See docs/archive/prd-diversity-overhaul.md (M1).
    Promise.all([thumbsUp, saved, thumbsDown]).then(([up, saves, down]) => {
      const passed = new Set(rowsOrThrow('feedback', down).map((r) => r.artist_id))
      const ids = [...rowsOrThrow('feedback', up), ...rowsOrThrow('saves', saves)].map((r) => r.artist_id)
      return [...new Set(ids)].filter((id) => id && !passed.has(id))
    }),

    supabase
      .from('users')
      .select('selected_genres, lastfm_taste, statsfm_taste')
      .eq('id', userId)
      .maybeSingle()
      .then(({ data, error }) => {
        if (error) throw new Error(`users read failed: ${error.message}`)
        return data
      }),

    // A thumbs-down outranks a play count, a save and a genre's top list. By
    // name: the roster can hold several rows for one artist (#168).
    thumbsDown
      .then((res) => readNameKeys(supabase, rowsOrThrow('feedback', res).map((r) => r.artist_id)))
      .then((keys) => new Set(keys.values())),
  ])
  // Picks are not run through this on purpose: a pick that was passed on later still starts the Feed.
  const allowed = (name: string) => !isPassed(disliked, name)

  const sampledLikes = sampleLikes(likedIds, userId)
  const everyFavourite = mergeLiked(userRow?.lastfm_taste as StoredTaste | null, userRow?.statsfm_taste as StoredTaste | null)
  const liked = everyFavourite.filter((a) => allowed(a.name))
  const chosenGenres = (userRow?.selected_genres as string[] | null) ?? []
  const userGenres = fillGenres(chosenGenres, liked, GENRE_SEEDS_PER_BUILD)
  // Five genres per build, sampled so every selected genre gets a turn (#216):
  // the first five alone meant a twelve-genre user was only ever seeded from five.
  const topGenres = shuffle([...userGenres]).slice(0, GENRE_SEEDS_PER_BUILD)

  let tagsFailed = 0
  const [likeNames, genreBatches] = await Promise.all([
    // Resolve sampled like/save IDs → names via the roster (the nightly cron
    // deletes old recommendation_cache rows, so a like would stop seeding).
    sampledLikes.length === 0
      ? Promise.resolve([] as string[])
      : supabase
          .from('artists')
          .select('name')
          .in('id', sampledLikes)
          .then((res) => rowsOrThrow('artists', res).map((row) => row.name as string).filter(Boolean)),
    // Genre seed names from Last.fm tags (each cached).
    topGenres.length === 0
      ? Promise.resolve([] as string[][])
      : // Default limit (20). Pre-#175 F15 a bare `.map(fn)` passed the array
      // INDEX as the limit, so genre seeds asked Last.fm for 0..4 artists.
      Promise.all(topGenres.map((tag) => lastfm.tagTopArtists(tag).catch((err) => {
        // A tag Last.fm failed on seeds nothing this build (it is not cached); the others still do (#352).
        tagsFailed++
        console.error(`[engine] tag_fail tag="${tag}" err=${err instanceof Error ? err.message : err}`)
        return [] as string[]
      }))),
  ])

  console.log(
    `[engine] gather userId=${userId} selected_genres=${JSON.stringify(topGenres)} ` +
    `dbSeeds=${dbSeeds.length} likesAndSaves=${likedIds.length} ` +
    `likeSample=${sampledLikes.length}/${LIKE_SAMPLE_SIZE} historyLiked=${liked.length} ` +
    `genreNames=${genreBatches.flat().length}`
  )

  const cap = seedCapFor(userGenres)
  // Old favourites only fill places nothing else wants.
  const history = sampleHistorySeeds(currentFavourites(liked), Math.floor(cap / 2))
  // Genres filled in from history don't hold the chosen genres' place.
  const genreNames = (chosen: boolean) =>
    shuffle([...new Set(genreBatches.filter((_, i) => chosenGenres.includes(topGenres[i]) === chosen).flat())].filter(allowed))
  const likes = shuffle(likeNames.filter(allowed))
  // One save must not narrow a whole Feed to its neighbours: without picks or history, curated artists join it.
  const curated = likes.length > 0 && dbSeeds.length === 0 && liked.length === 0 ? curatedArtists(disliked) : []
  const names = shareSeedPlaces(cap, {
    history,
    picks: shuffle([...dbSeeds]),
    likes,
    genres: genreNames(true),
    // Their own artists, old favourites too, before a genre's most famous ones.
    filler: [...sampleHistorySeeds(liked.filter((a) => !history.includes(a.name)), cap), ...genreNames(false), ...curated],
  })
  return { names, picks: dbSeeds, favourites: liked.map((a) => a.name), genres: userGenres, passed: disliked,
    passedFavourites: everyFavourite.filter((a) => !allowed(a.name)).map((a) => a.name), tags: { asked: topGenres.length, failed: tagsFailed } }
}

/**
 * Five artists for someone who gave too little to start from, none of them in `passed` (T3, #313): the full list is
 * drawn as before, the passed ones dropped, then five taken, so a passed one never leaves fewer. If every one was
 * passed on, the first five of the draw stay.
 */
export function curatedArtists(passed: ReadonlySet<string> = new Set()): string[] {
  const all = shuffle([...coldStartData.seeds]).map((s) => s.name)
  const kept = all.filter((name) => !isPassed(passed, name))
  return (kept.length > 0 ? kept : all).slice(0, 5)
}
