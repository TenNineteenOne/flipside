import { redirect } from "next/navigation"
import { safeAuth } from "@/lib/auth"
import { createServiceClient } from "@/lib/supabase/server"
import { getCachedUser } from "@/lib/user-cache"
import { getPlaylistState } from "@/lib/playlist/state"
import { SettingsForm } from "@/components/settings/settings-form"
import { DEFAULT_MUSIC_PLATFORM, isMusicPlatform } from "@/lib/music-links"
import { decryptUsername } from "@/lib/crypto/username"
import type { SourceStatus } from "@/lib/history/source-status"
import { DEFAULT_FAME_LEVEL, isFameLevel } from "@/lib/settings/fame"
import { SeedPicks } from "@/lib/seed-picks"

/** One source's status fields of its stored taste, as `<source>_at`, `_count` and `_error`. */
const TASTE_STATUS = (source: string) =>
  `${source}_at:${source}_taste->>at, ${source}_count:${source}_taste->count, ${source}_error:${source}_taste->>error`

export default async function SettingsPage() {
  const session = await safeAuth()
  if (!session?.user?.id) {
    redirect("/sign-in")
  }

  const userId = session.user.id
  const supabase = createServiceClient()
  // Everything below keys off the session id, so all three reads run at once.
  const [user, { data: taste, error: tasteErr }, { data: seedArtistsData, error: seedErr }, playlist] = await Promise.all([
    getCachedUser(userId),
    // Status fields only: the favourites lists in these blobs run to tens of KB.
    supabase
      .from("users")
      .select(`${TASTE_STATUS("lastfm")}, ${TASTE_STATUS("statsfm")}`)
      .eq("id", userId)
      .maybeSingle(),
    new SeedPicks(supabase, userId).list(),
    getPlaylistState(supabase, userId),
  ])

  // Show the error page, not a Settings that looks emptied (#249).
  if (tasteErr) throw tasteErr
  if (seedErr) throw seedErr

  let lastfmUsername: string | null = null
  let statsfmUsername: string | null = null
  try {
    lastfmUsername = decryptUsername(user?.lastfm_username ?? null)
  } catch (err) {
    console.error(`[settings-page] lastfm decrypt failed userId=${userId} err="${err instanceof Error ? err.message : err}"`)
  }
  try {
    statsfmUsername = decryptUsername(user?.statsfm_username ?? null)
  } catch (err) {
    console.error(`[settings-page] statsfm decrypt failed userId=${userId} err="${err instanceof Error ? err.message : err}"`)
  }

  /** Status only: the favourites stay on the server. Every stored taste has a count, so none means no taste. */
  const statusOf = (source: "lastfm" | "statsfm"): SourceStatus | null => {
    const t = taste as Record<string, unknown> | null
    const count = t?.[`${source}_count`] as number | null | undefined
    return count == null ? null : { at: (t![`${source}_at`] as string | null) ?? null, count, error: (t![`${source}_error`] as SourceStatus["error"] | null) ?? undefined }
  }

  const seedArtists = seedArtistsData.map((p) => ({ id: p.id, name: p.name, genres: [] as string[], imageUrl: p.imageUrl, popularity: 0 }))

  return (
    <SettingsForm
      playlist={playlist}
      initialFameLevel={isFameLevel(user?.fame_level) ? user.fame_level : DEFAULT_FAME_LEVEL}
      initialLastfmUsername={lastfmUsername}
      initialStatsfmUsername={statsfmUsername}
      initialLastfmStatus={statusOf("lastfm")}
      initialStatsfmStatus={statusOf("statsfm")}
      initialSelectedGenres={(user?.selected_genres as string[] | null) ?? []}
      initialSeedArtists={seedArtists}
      initialMusicPlatform={
        isMusicPlatform(user?.preferred_music_platform)
          ? user.preferred_music_platform
          : DEFAULT_MUSIC_PLATFORM
      }
    />
  )
}
