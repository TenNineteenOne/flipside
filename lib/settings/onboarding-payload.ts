import type { MusicPlatform } from "@/lib/music-links"
import type { SettingsPatch } from "@/lib/settings/patch-settings"

/**
 * The settings Continue or Skip saves in onboarding. Genres are always sent, empty on Skip or when none are
 * chosen: a retry after a partial failure must replace the genres the first try saved, not keep them (#318).
 */
export function onboardingSettings({ musicPlatform, weeklyPlaylist, skip, genreTags }: {
  musicPlatform: MusicPlatform
  weeklyPlaylist: boolean
  skip: boolean
  genreTags: string[]
}): SettingsPatch {
  return { preferredMusicPlatform: musicPlatform, ...(weeklyPlaylist && { weeklyPlaylist: true }), selectedGenres: skip ? [] : genreTags }
}
