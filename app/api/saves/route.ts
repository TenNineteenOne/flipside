import { createServiceClient } from "@/lib/supabase/server"
import { apiError, dbError } from "@/lib/errors"
import { isValidArtistId } from "@/lib/spotify-ids"
import { FeedQueue } from "@/lib/feed-queue"
import { withAuthedJsonRoute } from "@/lib/api/with-authed-route"
import { ensureCurrentChallenge, getISOWeekStart } from "@/lib/challenges/engine"

export const POST = withAuthedJsonRoute(async ({ userId, body: rawBody }) => {
  const { artistId } = rawBody as { artistId?: string }

  if (!artistId || !isValidArtistId(artistId)) {
    return apiError("Valid artistId (uuid) is required", 400)
  }

  const supabase = createServiceClient()

  // Only kept with the save: /saved shows the name on `artists`.
  const { data: artist } = await supabase.from("artists").select("name").eq("id", artistId).maybeSingle()

  // Insert-or-nothing: the answer says whether this request made the row, so only a brand-new save
  // counts toward the weekly challenge, also when two tabs save at once (#349). A re-save changes nothing.
  const { data: created, error: saveError } = await supabase
    .from("saves")
    .upsert(
      {
        user_id: userId,
        artist_id: artistId,
        artist_name: artist?.name || null,
      },
      { onConflict: "user_id,artist_id", ignoreDuplicates: true }
    )
    .select("artist_id")

  if (saveError) return dbError(saveError, "saves/upsert")

  // markSeen is independent of the challenge credit: run them together.
  const settled = await Promise.allSettled([
    new FeedQueue(supabase, userId).markSeen(artistId),
    (async () => {
      if (created.length > 0) {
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
    })(),
  ])
  // Both always finish (serverless can cut an unawaited credit off); then the first failure fails the save.
  for (const r of settled) if (r.status === "rejected") throw r.reason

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
