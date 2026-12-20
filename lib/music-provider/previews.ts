import type { Track } from "./types"
import { searchTracksByArtist } from "./itunes"
import { searchDeezerTracksByArtist } from "./deezer"
import { playableTracks } from "@/lib/recommendation/confirm-previews"

/**
 * Preview lookup: iTunes first, Deezer when iTunes failed (null), found
 * nothing, or found only tracks without a preview URL. Returns playable
 * tracks only. `[]` (definitive none) needs iTunes to have answered: with
 * iTunes null, a Deezer [] (which includes "no exact-name match") is null,
 * so no negative is cached while iTunes is failing.
 */
export async function searchPreviews(name: string, limit = 5): Promise<Track[] | null> {
  const raw = await searchTracksByArtist(name, "US", limit).catch(() => null)
  const it = raw && playableTracks(raw)
  if (it && it.length > 0) return it
  const dz = await searchDeezerTracksByArtist(name, limit).catch(() => null)
  const dzPlayable = dz && playableTracks(dz)
  if (dzPlayable && dzPlayable.length > 0) return dzPlayable
  return it === null ? null : []
}
