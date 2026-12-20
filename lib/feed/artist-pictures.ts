/**
 * Artist pictures (#167). Last.fm has none, so an artist without one gets the album cover of a
 * confirmed preview, stored on its `artists` row. Server-only. Fill-only: a stored picture is never replaced.
 */
import type { SupabaseClient } from "@supabase/supabase-js"
import { extractArtistColor } from "@/lib/colour-extraction"
import { searchTracksByArtist } from "@/lib/music-provider/itunes"
import { PreviewStore } from "@/lib/recommendation/preview-store"
import { readAllRows } from "@/lib/recommendation/exclusions"

type Client = Pick<SupabaseClient, "from">

/** `.in()` lists go in the URL: 200 uuids is about 8 KB. */
const CHUNK = 200
const PARALLEL = 5
/** iTunes searches per run, for picked artists that never had previews fetched. */
const MAX_LOOKUPS = 20
const MAX_COLOURS = 300

async function inBatches<T>(items: T[], run: (item: T) => Promise<unknown>, deadline = Infinity) {
  for (let i = 0; i < items.length && Date.now() < deadline; i += PARALLEL) {
    await Promise.all(items.slice(i, i + PARALLEL).map(run))
  }
}

/**
 * Returns id → picture for those of `ids` that have one afterwards. `lookUp` also searches iTunes
 * for artists with no previews yet. Never throws: a picture is decoration.
 */
export async function fillArtistPictures(
  supabase: Client,
  ids: string[],
  { lookUp = false }: { lookUp?: boolean } = {},
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const store = new PreviewStore(supabase)
  let lookups = lookUp ? MAX_LOOKUPS : 0
  try {
    for (let i = 0; i < ids.length; i += CHUNK) {
      const { data, error } = await supabase
        .from("artists")
        .select("id, name, image_url")
        .in("id", ids.slice(i, i + CHUNK))
      if (error) throw new Error(error.message)
      const bare: { id: string; name: string }[] = []
      for (const a of data ?? []) {
        if (a.image_url) out.set(a.id, a.image_url)
        else bare.push(a)
      }
      const tracks = await store.readForDisplay(bare.map((a) => a.id))
      await inBatches(bare, async ({ id, name }) => {
        let found = tracks.get(id)
        if (!found?.length && lookups > 0) {
          lookups--
          found = (await store.serveTracks(id, name, (n) => searchTracksByArtist(n, "US", 5)))?.tracks
        }
        const cover = found?.find((t) => t.albumImageUrl)?.albumImageUrl
        if (!cover) return
        const { error: writeErr } = await supabase.from("artists").update({ image_url: cover }).eq("id", id).is("image_url", null)
        if (writeErr) console.error(`[artist-pictures] write failed id=${id} err=${writeErr.message}`)
        else out.set(id, cover)
      })
    }
  } catch (err) {
    console.error("[artist-pictures] fill failed", err instanceof Error ? err.message : err)
  }
  return out
}

/** Nightly: pictures and cover colours for artists already stored without them. */
export async function backfillArtistPictures(supabase: Client, deadline: number): Promise<void> {
  try {
    const bare = await readAllRows<{ id: string }>(() => supabase.from("artists").select("id").is("image_url", null))
    let filled = 0
    for (let i = 0; i < bare.data.length && Date.now() < deadline; i += CHUNK) {
      filled += (await fillArtistPictures(supabase, bare.data.slice(i, i + CHUNK).map((a) => a.id))).size
    }

    // Picked artists are never recommended, so most have no previews to take a cover from.
    const seeds = await readAllRows<{ id: string; artist_id: string }>(() =>
      supabase.from("seed_artists").select("id, artist_id"),
    )
    const bareIds = new Set(bare.data.map((a) => a.id))
    // Shuffled, so names iTunes lacks can't hold the lookup cap every night.
    const picked = [...new Set(seeds.data.map((s) => s.artist_id))]
      .filter((id) => bareIds.has(id))
      .sort(() => Math.random() - 0.5)
    if (Date.now() < deadline) await fillArtistPictures(supabase, picked, { lookUp: true })

    const { data: plain } = await supabase
      .from("artists")
      .select("id, image_url")
      .is("artist_color", null)
      .not("image_url", "is", null)
      .limit(MAX_COLOURS)
    await inBatches(
      plain ?? [],
      async (a) => {
        const color = await extractArtistColor(a.image_url)
        // The fallback means the download or read failed: leave it null so a later night retries.
        if (color !== "#8b5cf6") await supabase.from("artists").update({ artist_color: color }).eq("id", a.id)
      },
      deadline,
    )
    console.log(`[artist-pictures] imageless=${bare.data.length} filled=${filled}`)
  } catch (err) {
    console.error("[artist-pictures] backfill failed", err instanceof Error ? err.message : err)
  }
}

/** The user's picked artists, with the artist's current picture over the copy taken when picked. */
export async function readPickedArtists(supabase: Client, userId: string) {
  const { data, error } = await supabase
    .from("seed_artists")
    .select("artist_id, name, image_url")
    .eq("user_id", userId)
    .order("added_at", { ascending: true })
  if (error || !data?.length) return { data: [], error }
  const { data: rows } = await supabase
    .from("artists")
    .select("id, image_url")
    .in("id", data.map((r) => r.artist_id))
  const pictures = new Map((rows ?? []).map((a) => [a.id, a.image_url]))
  return {
    data: data.map((r) => ({
      id: r.artist_id as string,
      name: r.name as string,
      imageUrl: (pictures.get(r.artist_id) || r.image_url || null) as string | null,
    })),
    error: null,
  }
}
