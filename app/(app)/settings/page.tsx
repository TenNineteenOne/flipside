import { redirect } from "next/navigation"
import { safeAuth } from "@/lib/auth"
import { createServiceClient } from "@/lib/supabase/server"
import { getCachedUser } from "@/lib/user-cache"
import { getPlaylistState } from "@/lib/playlist/state"
import { SettingsForm } from "@/components/settings/settings-form"
import { DEFAULT_MUSIC_PLATFORM, isMusicPlatform } from "@/lib/music-links"
import { decryptUsername } from "@/lib/crypto/username"
import type { SourceStatus } from "@/lib/history/source-status"
import type { StoredTaste } from "@/lib/history/taste"
import { DEFAULT_FAME_LEVEL, isFameLevel } from "@/lib/settings/fame"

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
    supabase
      .from("users")
      .select("lastfm_taste, statsfm_taste")
      .eq("id", userId)
      .maybeSingle(),
    supabase
      .from("seed_artists")
      .select("artist_id, name, image_url")
      .eq("user_id", userId)
      .order("added_at", { ascending: true }),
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

  /** Status only: the favourites stay on the server. */
  const statusOf = (t: StoredTaste | null | undefined): SourceStatus | null =>
    t ? { at: t.at, count: t.count, error: t.error } : null

  const seedArtists = (seedArtistsData ?? []).map((r) => ({
    id: r.artist_id,
    name: r.name,
    genres: [] as string[],
    imageUrl: r.image_url,
    popularity: 0,
  }))

  return (
    <SettingsForm
      userSeed={userId}
      playlist={playlist}
      initialFameLevel={isFameLevel(user?.fame_level) ? user.fame_level : DEFAULT_FAME_LEVEL}
      initialLastfmUsername={lastfmUsername}
      initialStatsfmUsername={statsfmUsername}
      initialLastfmStatus={statusOf(taste?.lastfm_taste as StoredTaste | null)}
      initialStatsfmStatus={statusOf(taste?.statsfm_taste as StoredTaste | null)}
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
