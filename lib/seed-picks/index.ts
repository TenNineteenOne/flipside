/**
 * Seed picks ("Pick" in CONTEXT.md): the artists someone chose in onboarding or Settings, one `seed_artists` row each.
 * This module is the one place that adds, removes, lists and counts them; both routes that add picks use `add`.
 *
 * The 200 cap is the database's (migration 0043's trigger, which also queues two tabs adding at once): `add` turns its
 * refusal into a 400. Re-sending a pick the person already has is always allowed.
 */
import { apiError, dbError } from "@/lib/errors"
import type { ServiceClient } from "@/lib/api/with-authed-route"
import type { ValidatedSeedArtist } from "@/lib/seed-artist-validation"

export const MAX_SEED_ARTISTS = 200

export interface SeedPick {
  id: string
  name: string
  imageUrl: string | null
}

export class SeedPicks {
  constructor(
    private readonly supabase: ServiceClient,
    private readonly userId: string,
  ) {}

  /** Add picks (validated, at most MAX_SEED_ARTISTS). The error response to send, or null once they are saved. */
  async add(artists: ReadonlyArray<ValidatedSeedArtist>, tag: string): Promise<Response | null> {
    const rows = artists.map((a) => ({ user_id: this.userId, artist_id: a.id, name: a.name, image_url: a.imageUrl }))
    const { error } = await this.supabase.from("seed_artists").upsert(rows, { onConflict: "user_id,artist_id" })
    if (error?.code === "23514") return apiError(`Cannot exceed ${MAX_SEED_ARTISTS} seed artists`, 400)
    if (error) return dbError(error, `${tag}/upsert`)
    return null
  }

  async remove(artistId: string): Promise<{ error: { message: string } | null }> {
    return this.supabase.from("seed_artists").delete().eq("user_id", this.userId).eq("artist_id", artistId)
  }

  /** Oldest first. */
  async list(): Promise<{ data: SeedPick[]; error: { message: string } | null }> {
    const { data, error } = await this.supabase
      .from("seed_artists")
      .select("artist_id, name, image_url")
      .eq("user_id", this.userId)
      .order("added_at", { ascending: true })
    return { data: (data ?? []).map((r) => ({ id: r.artist_id, name: r.name, imageUrl: r.image_url })), error }
  }

  /** How many picks. Throws on a failed read (`[<tag>] seed_artists read failed: …`): it is not "no picks" (#249, #313). */
  async count(tag: string): Promise<number> {
    const { count, error } = await this.supabase.from("seed_artists").select("id", { count: "exact", head: true }).eq("user_id", this.userId)
    // A HEAD that gets an empty 404 gives neither an error nor a count.
    if (error || count === null) throw new Error(`[${tag}] seed_artists read failed: ${error?.message || "no count returned"}`)
    return count
  }
}
