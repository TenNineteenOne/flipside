import type { Track } from "./types"
import { searchTracksByArtist } from "./itunes"
import { searchDeezerTracksByArtist } from "./deezer"

/**
 * Preview lookup: iTunes first, Deezer when iTunes failed (null) or found
 * nothing ([]). Null only when no source gave a definitive answer; iTunes's
 * definitive [] stands when Deezer fails.
 */
export async function searchPreviews(name: string, limit = 5): Promise<Track[] | null> {
  const it = await searchTracksByArtist(name, "US", limit).catch(() => null)
  if (it && it.length > 0) return it
  const dz = await searchDeezerTracksByArtist(name, limit).catch(() => null)
  if (dz && dz.length > 0) return dz
  if (it !== null || dz !== null) return []
  return null
}
