import { headers } from "next/headers"
import { redirect } from "next/navigation"
import { safeAuth } from "@/lib/auth"
import { createServiceClient } from "@/lib/supabase/server"
import { getCachedUser } from "@/lib/user-cache"
import { FeedClient } from "@/components/feed/feed-client"
import { RecommendationsLoader } from "@/components/feed/recommendations-loader"
import { DEFAULT_MUSIC_PLATFORM, isMusicPlatform, type MusicPlatform } from "@/lib/music-links"
import { getUnseenRecommendations, type UnseenRecommendation } from "@/lib/recommendation/feed-query"
import { isRenderableRow, loadFeedCards } from "@/lib/cards/feed-cards"
import { guessFeedLayout } from "@/lib/feed/layout-guess"
import { ensureCurrentChallenge } from "@/lib/challenges/engine"
import { getPlaylistState } from "@/lib/playlist/state"
import type { ChallengePayload } from "@/components/feed/challenge-strip"

export default async function FeedPage() {
  const session = await safeAuth()
  if (!session?.user?.id) {
    redirect("/sign-in")
  }

  const userId = session.user.id
  const supabase = createServiceClient()

  // Recs only need the session id, so they run alongside the user lookup
  // instead of after it. Without undergroundMode the helper reads
  // users.fame_level itself, in parallel with the cache fetch. The no-op catch
  // keeps a rejection unhandled-free if a redirect below throws first;
  // awaiting the promise later still rejects as before.
  const recsPromise = getUnseenRecommendations(supabase, userId, { limit: 20 })
  recsPromise.catch(() => {})

  // Look up user row (request-scoped cache — layout.tsx already fetched this)
  const user = await getCachedUser(userId)
  if (!user) {
    redirect("/sign-in?reauth=1") // stale JWT, row gone: the proxy lets this through
  }

  // Resume onboarding: the proxy sends a signed-in "/" here, so this is the
  // only way back for someone who signed up and left before finishing. The
  // onboarding PATCH stamps
  // onboarding_completed_at (even on Skip), so finishing can't loop back.
  if (!user.onboarding_completed_at && !user.lastfm_username) {
    const { count } = await supabase
      .from("seed_artists")
      .select("id", { count: "exact", head: true })
      .eq("user_id", user.id)
    if ((count ?? 0) === 0) redirect("/onboarding")
  }

  // Cached recommendations, re-filtered by the user's current
  // fame level (stop 0 = underground cap) so a just-toggled setting is honored on first paint
  // instead of waiting for the client poll to replace the list.
  let recs: UnseenRecommendation[]
  try {
    recs = await recsPromise
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error(`[feed-page] recs err="${message}" userId=${user.id}`)
    throw new Error(`Failed to load recommendations: ${message}`)
  }

  // Filter out entries missing essential artist data
  const validRecs = (recs ?? []).filter(isRenderableRow)

  const musicPlatform: MusicPlatform = isMusicPlatform(user.preferred_music_platform)
    ? user.preferred_music_platform
    : DEFAULT_MUSIC_PLATFORM

  // No valid recommendations — client component triggers generation and refreshes
  if (validRecs.length === 0) {
    return <RecommendationsLoader />
  }

  // Not awaited: FeedClient streams the strip in under Suspense, so the feed never waits on it.
  const challengePromise = loadChallenge(supabase, user.id)

  // Assemble cards (tracks-cache fallback, colour lift, playable filter,
  // interleave — see lib/cards/feed-cards).
  // Saves for the shown artists, so one saved without a rating still reads "Saved" after a reload.
  // Best-effort: a failed read just starts every card unsaved, as before.
  const [cards, { data: saves }, playlist] = await Promise.all([
    loadFeedCards(supabase, validRecs),
    supabase.from("saves").select("artist_id").eq("user_id", user.id).in("artist_id", validRecs.map((r) => r.artist_id)),
    getPlaylistState(supabase, user.id),
  ])

  return (
    <FeedClient
      recommendations={cards}
      initialSavedIds={(saves ?? []).map((s) => s.artist_id as string)}
      musicPlatform={musicPlatform}
      initialLayout={guessFeedLayout(await headers())}
      challengePromise={challengePromise}
      playlist={playlist}
    />
  )
}

/** Best-effort: the challenge is a secondary surface, so any failure resolves null (no strip) instead of rejecting. */
async function loadChallenge(supabase: ReturnType<typeof createServiceClient>, userId: string): Promise<ChallengePayload | null> {
  try {
    const c = await ensureCurrentChallenge(supabase, userId)
    if (!c?.template) return null
    return { description: c.template.description, progress: c.progress, target: c.target, completed: !!c.completedAt }
  } catch (err) {
    console.error("[feed-page] loadChallenge failed", err instanceof Error ? err.message : err)
    return null
  }
}
