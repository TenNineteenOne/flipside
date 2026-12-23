import type { MusicPlatform } from "@/lib/music-links"
import type { SettingsPatch } from "@/lib/settings/patch-settings"

/**
 * The settings Continue or Skip saves in onboarding. The chosen genres, unless Skip. Otherwise an empty list only when
 * an earlier try on this page sent genres (`sentGenres`): a retry after a partial failure must replace them, not keep
 * them (#318). With none sent, the genres are left out, so a Skip in a stale second tab keeps the ones already saved.
 */
export function onboardingSettings({ musicPlatform, weeklyPlaylist, skip, genreTags, sentGenres }: {
  musicPlatform: MusicPlatform
  weeklyPlaylist: boolean
  skip: boolean
  genreTags: string[]
  sentGenres: boolean
}): SettingsPatch {
  const genres = skip ? [] : genreTags
  return { preferredMusicPlatform: musicPlatform, ...(weeklyPlaylist && { weeklyPlaylist: true }), ...((genres.length > 0 || sentGenres) && { selectedGenres: genres }) }
}
