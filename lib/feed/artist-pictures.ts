/**
 * Artist pictures (#167). Last.fm has none, so an artist without one gets the album cover of a
 * confirmed preview, stored on its `artists` row. Server-only. Fill-only: a stored picture is never replaced.
 */
import type { SupabaseClient } from "@supabase/supabase-js"
import { extractArtistColor } from "@/lib/colour-extraction"
import { PreviewStore } from "@/lib/recommendation/preview-store"
import { readAllRows } from "@/lib/recommendation/exclusions"

type Client = Pick<SupabaseClient, "from">

/** `.in()` lists go in the URL: 200 uuids is about 8 KB. */
const CHUNK = 200
const PARALLEL = 5
const MAX_COLOURS = 300

async function inBatches<T>(items: T[], run: (item: T) => Promise<unknown>, deadline = Infinity) {
  for (let i = 0; i < items.length && Date.now() < deadline; i += PARALLEL) {
    await Promise.all(items.slice(i, i + PARALLEL).map(run))
  }
}

/** Returns id → picture for those of `ids` that have one afterwards. Never throws: a picture is decoration. */
export async function fillArtistPictures(supabase: Client, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const store = new PreviewStore(supabase)
  try {
    for (let i = 0; i < ids.length; i += CHUNK) {
      const { data, error } = await supabase
        .from("artists")
        .select("id, image_url")
        .in("id", ids.slice(i, i + CHUNK))
      if (error) throw new Error(error.message)
      const bare: string[] = []
      for (const a of data ?? []) {
        if (a.image_url) out.set(a.id, a.image_url)
        else bare.push(a.id)
      }
      const tracks = await store.readForDisplay(bare)
      await inBatches(bare, async (id) => {
        const cover = tracks.get(id)?.find((t) => t.albumImageUrl)?.albumImageUrl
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
