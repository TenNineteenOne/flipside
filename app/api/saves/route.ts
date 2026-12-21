import { createServiceClient } from "@/lib/supabase/server"
import { apiError, dbError } from "@/lib/errors"
import { isValidArtistId, isValidSpotifyId } from "@/lib/spotify-ids"
import { FeedQueue } from "@/lib/feed-queue"
import { withAuthedJsonRoute } from "@/lib/api/with-authed-route"
import { ensureCurrentChallenge, getISOWeekStart } from "@/lib/challenges/engine"

export const POST = withAuthedJsonRoute(async ({ userId, body: rawBody }) => {
  const { artistId, spotifyTrackId } = rawBody as { artistId?: string; spotifyTrackId?: string }

  if (!artistId || !isValidArtistId(artistId)) {
    return apiError("Valid artistId (uuid) is required", 400)
  }
  if (spotifyTrackId !== undefined && !isValidSpotifyId(spotifyTrackId)) {
    return apiError("Invalid spotifyTrackId format", 400)
  }

  const supabase = createServiceClient()

  // Only kept with the save: /saved shows the name on `artists`.
  const { data: artist } = await supabase.from("artists").select("name").eq("id", artistId).maybeSingle()

  // Only a brand-new row counts toward the weekly challenge (re-saves don't).
  const { data: existingSave, error: lookupError } = await supabase
    .from("saves")
    .select("artist_id")
    .eq("user_id", userId)
    .eq("artist_id", artistId)
    .maybeSingle()
  // A failed read is not "not saved yet": it would credit the same save twice (#313).
  if (lookupError) return dbError(lookupError, "saves/lookup")

  // Upsert the artist bookmark (idempotent — unique on user_id + artist_id)
  const { error: saveError } = await supabase
    .from("saves")
    .upsert(
      {
        user_id: userId,
        artist_id: artistId,
        spotify_track_id: spotifyTrackId ?? null,
        artist_name: artist?.name || null,
      },
      { onConflict: "user_id,artist_id" }
    )

  if (saveError) return dbError(saveError, "saves/upsert")

  if (!existingSave) {
    // The progress RPC no-ops without this week's row, so assign it first. Best-effort.
    try {
      // A failed assign must not skip the credit: the row usually exists already (#249).
      await ensureCurrentChallenge(supabase, userId).catch((err) => {
        console.error("[saves] ensure-challenge failed", err instanceof Error ? err.message : err)
      })
      const { error: rpcError } = await supabase.rpc("rpc_increment_challenge_progress", {
        p_user_id: userId,
        p_week_start: getISOWeekStart(),
        p_signal: "save",
        p_increment: 1,
      })
      if (rpcError) console.error(`[saves] challenge-progress err=${rpcError.message}`)
    } catch (err) {
      console.error("[saves] challenge credit failed", err instanceof Error ? err.message : err)
    }
  }

  await new FeedQueue(supabase, userId).markSeen(artistId)

  // playlistId is always null: the Spotify-playlist branch was removed with the
  // dead user-token surface (#175 A1). Kept in the body for response-shape parity.
  return Response.json({ success: true, saved: true, playlistId: null })
})

export const DELETE = withAuthedJsonRoute(async ({ userId, body: rawBody }) => {
  const { artistId } = rawBody as { artistId?: string }
  if (!artistId || !isValidArtistId(artistId)) {
    return apiError("Valid artistId (uuid) is required", 400)
  }

  const supabase = createServiceClient()
  const { error } = await supabase
    .from("saves")
    .delete()
    .eq("user_id", userId)
    .eq("artist_id", artistId)

  if (error) return dbError(error, "saves/delete")

  return Response.json({ success: true })
})
