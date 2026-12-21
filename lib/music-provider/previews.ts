import { searchTracksByArtist } from "./itunes"
import { searchDeezerTracksByArtist } from "./deezer"
import { playableTracks, UNSURE, type PreviewAnswer } from "@/lib/recommendation/confirm-previews"

/**
 * Names iTunes had no preview for while Deezer was failing, and when to ask again. `[]` needs both
 * sources to have answered (#284), so such a name is not cached as "no preview" in the database;
 * this (returning UNSURE) stops every Feed run in a long Deezer outage from asking iTunes about it again.
 * shortcut: per server instance, 10 minutes, capped; a database row would need a second short-lived kind of negative.
 */
const askAgainAt = new Map<string, number>()
const ASK_AGAIN_MS = 10 * 60_000
const ASK_AGAIN_MAX = 2000
export const forgetUnansweredPreviews = () => askAgainAt.clear()

/**
 * Preview lookup: iTunes first, Deezer when iTunes failed (null), found
 * nothing, or found only tracks without a preview URL. Returns playable
 * tracks only. `[]` (definitive none) needs BOTH sources to have answered:
 * with iTunes null the answer is null (a failure). With iTunes [] and Deezer
 * failed it is UNSURE: no negative is cached, but it is not an outage either.
 */
export async function searchPreviews(name: string, limit = 5): Promise<PreviewAnswer> {
  const key = name.toLowerCase()
  if ((askAgainAt.get(key) ?? 0) > Date.now()) return UNSURE
  const raw = await searchTracksByArtist(name, "US", limit).catch(() => null)
  const it = raw && playableTracks(raw)
  if (it && it.length > 0) return it
  const dz = await searchDeezerTracksByArtist(name, limit).catch(() => null)
  const dzPlayable = dz && playableTracks(dz)
  if (dzPlayable && dzPlayable.length > 0) return dzPlayable
  if (it === null) return null
  if (dz === null) {
    if (askAgainAt.size >= ASK_AGAIN_MAX) askAgainAt.clear()
    askAgainAt.set(key, Date.now() + ASK_AGAIN_MS)
    return UNSURE
  }
  return []
}
