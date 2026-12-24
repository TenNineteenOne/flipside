import type { ServiceClient } from "@/lib/api/with-authed-route"
import { shownTracks, type CardArtist } from "@/lib/cards/card-artist"
import { resolveTrackIds, type Candidate } from "@/lib/playlist/match"
import { playlistUrl } from "@/lib/playlist/state"
import { FeedQueue, type Feed } from "@/lib/feed-queue"
import { getOwnerToken, spotifyApi, SpotifyError } from "@/lib/spotify/owner"

export type AssembleResult =
  | { ok: true; playlistUrl: string; trackCount: number; missingArtists: number; artistIds: string[] }
  | { ok: false; reason: "empty_feed" | "no_matches" | "grant" | "busy" | "failed" }

export function playlistCandidates(cards: CardArtist[]): Candidate[] {
  return cards.flatMap((c) => shownTracks(c.topTracks).map((track) => ({ artistName: c.name, track })))
}

const putTracks = (token: string, playlistId: string, ids: string[]) =>
  spotifyApi(token, "PUT", `/playlists/${playlistId}/items`, { uris: ids.map((id) => `spotify:track:${id}`) })

/**
 * Make the user's playlist hold exactly the songs of their current Feed, rated artists included.
 * Callers claim `playlist_requested_at` first, so one user never has two of these
 * running (which could create two playlists). Never throws.
 */
export async function assemblePlaylist(supabase: ServiceClient, userId: string, feed?: Feed): Promise<AssembleResult> {
  const started = Date.now()
  try {
    feed ??= await new FeedQueue(supabase, userId).load()
    const { data: user, error: userErr } = await supabase.from("users").select("flipside_playlist_id").eq("id", userId).maybeSingle()
    if (userErr || !user) throw new Error(`user read failed: ${userErr?.message ?? "no row"}`)
    // A playlist from a partial Feed would lose artists and be stamped up to date (#291).
    if (feed.partial) throw new Error("feed read was partial")
    const candidates = playlistCandidates(feed.cards)
    if (candidates.length === 0) return { ok: false, reason: "empty_feed" }

    const token = await getOwnerToken(supabase)
    const { ids: matches, searches } = await resolveTrackIds(supabase, token, candidates)
    const ids = [...new Set(matches.filter((id) => id !== null))]
    const matched = new Set(candidates.filter((_, i) => matches[i]).map((c) => c.artistName))
    const missingArtists = feed.cards.filter((c) => !matched.has(c.name)).length
    if (ids.length === 0) return { ok: false, reason: "no_matches" }

    const create = async () => {
      const made = await spotifyApi<{ id: string }>(token, "POST", "/me/playlists", {
        name: "Flipside Feed",
        description: "New artists from your Flipside Feed. The songs change when your Feed does.",
        public: true, // the link must open for someone who is not the owner
      })
      // Saved before any songs go in: a later failure then reuses this playlist instead of making another.
      const { error } = await supabase.from("users").update({ flipside_playlist_id: made.id }).eq("id", userId)
      if (error) throw new Error(`playlist id write failed: ${error.message}`)
      return made.id
    }

    let playlistId: string = user.flipside_playlist_id ?? (await create())
    try {
      await putTracks(token, playlistId, ids)
    } catch (err) {
      if (!(err instanceof SpotifyError && err.status === 404)) throw err
      playlistId = await create() // the stored playlist no longer exists
      await putTracks(token, playlistId, ids)
    }

    // The songs are in. A failed stamp must not hide the link.
    const { error: stampErr } = await supabase
      .from("users")
      .update({ weekly_playlist_updated_at: new Date().toISOString(), playlist_artist_ids: feed.ids })
      .eq("id", userId)
    if (stampErr) console.error(`[playlist] stamp failed err="${stampErr.message}"`)
    console.log(`[playlist] updated artists=${feed.cards.length} songs=${ids.length}/${candidates.length} missingArtists=${missingArtists} searches=${searches} ms=${Date.now() - started}`)
    return { ok: true, playlistUrl: playlistUrl(playlistId), trackCount: ids.length, missingArtists, artistIds: feed.ids }
  } catch (err) {
    console.error(`[playlist] failed err="${err instanceof Error ? err.message : err}"`)
    return { ok: false, reason: err instanceof SpotifyError && err.kind !== "api" ? err.kind : "failed" }
  }
}

/** Account deletion: empty the playlist, best effort (Spotify has no delete for playlists). */
export async function clearPlaylist(supabase: ServiceClient, userId: string): Promise<void> {
  try {
    const { data } = await supabase.from("users").select("flipside_playlist_id").eq("id", userId).maybeSingle()
    if (!data?.flipside_playlist_id) return
    await putTracks(await getOwnerToken(supabase), data.flipside_playlist_id, [])
  } catch (err) {
    console.error(`[playlist] clear failed err="${err instanceof Error ? err.message : err}"`)
  }
}
