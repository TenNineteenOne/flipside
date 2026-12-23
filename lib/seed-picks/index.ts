/**
 * Seed picks ("Pick" in CONTEXT.md): the artists someone chose in onboarding or Settings, one `seed_artists` row each.
 * This module is the one place that adds, removes, lists and counts them; both routes that add picks use `add`.
 *
 * A pick's name is the roster's (`artists.name`, read by artist_id: docs/adr/0001), never the browser's. The stored
 * `name` column is a copy, written from the roster; it is the name only for a pick with no artist_id (the column is
 * nullable, and the database checks make such picks; neither route can).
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
    // At most MAX_SEED_ARTISTS (200: the most ids one list-read request carries) ids, so one `.in()` read.
    const { data: roster, error: readErr } = await this.supabase.from("artists").select("id, name").in("id", artists.map((a) => a.id))
    if (readErr) return dbError(readErr, `${tag}/roster`)
    const names = new Map((roster ?? []).map((r) => [r.id as string, r.name as string]))
    // The same answer the foreign key gives (dbError maps its 23503 to this).
    if (artists.some((a) => !names.has(a.id))) return apiError("Artist not found", 404)

    const rows = artists.map((a) => ({ user_id: this.userId, artist_id: a.id, name: names.get(a.id)!, image_url: a.imageUrl }))
    const { error } = await this.supabase.from("seed_artists").upsert(rows, { onConflict: "user_id,artist_id" })
    if (error?.code === "23514") return apiError(`Cannot exceed ${MAX_SEED_ARTISTS} seed artists`, 400)
    if (error) return dbError(error, `${tag}/upsert`)
    return null
  }

  async remove(artistId: string): Promise<{ error: { message: string } | null }> {
    return this.supabase.from("seed_artists").delete().eq("user_id", this.userId).eq("artist_id", artistId)
  }

  /** Oldest first, each with the roster's name. */
  async list(): Promise<{ data: SeedPick[]; error: { message: string } | null }> {
    const { data, error } = await this.supabase
      .from("seed_artists")
      .select("artist_id, name, image_url, artists(name)")
      .eq("user_id", this.userId)
      .order("added_at", { ascending: true })
    const picks = (data ?? []).map((r) => ({
      id: r.artist_id,
      name: (r.artists as unknown as { name: string } | null)?.name ?? r.name,
      imageUrl: r.image_url,
    }))
    return { data: picks, error }
  }

  /** How many picks. Throws on a failed read (`[<tag>] seed_artists read failed: …`): it is not "no picks" (#249, #313). */
  async count(tag: string): Promise<number> {
    const { count, error } = await this.supabase.from("seed_artists").select("id", { count: "exact", head: true }).eq("user_id", this.userId)
    // A HEAD that gets an empty 404 gives neither an error nor a count.
    if (error || count === null) throw new Error(`[${tag}] seed_artists read failed: ${error?.message || "no count returned"}`)
    return count
  }
}
