/**
 * Artist pictures and cover colours (#167): the one module that writes `artists.image_url` and `artists.artist_color`.
 * Last.fm has no pictures, so an artist without one gets the album cover of a confirmed preview, stored on its
 * `artists` row. Server-only. Fill-only: a stored picture is never replaced.
 */
import type { SupabaseClient } from "@supabase/supabase-js"
import { NO_COLOUR } from "@/lib/color-utils"
import { extractArtistColor } from "@/lib/colour-extraction"
import { PreviewStore } from "@/lib/recommendation/preview-store"
import { readAllRows } from "@/lib/supabase/read-all-rows"
import { IN_CHUNK } from "@/lib/supabase/in-chunk"

type Client = Pick<SupabaseClient, "from">

const CHUNK = IN_CHUNK
const PARALLEL = 5
const MAX_COLOURS = 300

async function inBatches<T>(items: T[], run: (item: T) => Promise<unknown>, deadline = Infinity) {
  for (let i = 0; i < items.length && Date.now() < deadline; i += PARALLEL) {
    await Promise.all(items.slice(i, i + PARALLEL).map(run))
  }
}

/** Returns id → picture for those of `ids` that have one afterwards. Never throws: a picture is decoration. No batch of writes starts after `deadline`. */
export async function fillArtistPictures(supabase: Client, ids: string[], deadline = Infinity): Promise<Map<string, string>> {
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
      }, deadline)
    }
  } catch (err) {
    console.error("[artist-pictures] fill failed", err instanceof Error ? err.message : err)
  }
  return out
}

/**
 * Artist id → cover colour for these Feed rows, worked out and stored on `artists` where it is missing. `pictures` is
 * what `fillArtistPictures` answered for them. Never throws; an unreadable colour map gives an empty map (missing
 * colours fall back to a hue). No batch of extractions starts after `deadline` (one takes up to 13 s: download, parse).
 */
export async function fillArtistColours(
  supabase: Client,
  rows: Array<{ artist_id: string; artist_data: unknown }>,
  pictures: Map<string, string>,
  deadline = Infinity,
): Promise<Map<string, string | null>> {
  const ids = rows.map((r) => r.artist_id)
  const { data, error } = await supabase.from("artists").select("id, artist_color").in("id", ids)
  // An unreadable colour map would make every row "need colour" and refetch every image; skip this pass instead.
  if (error) {
    console.error(`[generate] color-read-fail err=${error.message}`)
    return new Map()
  }
  const colours = new Map<string, string | null>()
  for (const row of data ?? []) colours.set(row.id, row.artist_color ?? null)

  const needsColour = rows.filter((r) => {
    const c = colours.get(r.artist_id)
    return !c || c.toLowerCase() === NO_COLOUR
  })
  await inBatches(needsColour, async (r) => {
    try {
      const imageUrl = pictures.get(r.artist_id) ?? (r.artist_data as { imageUrl?: string | null } | null)?.imageUrl
      if (!imageUrl) return
      const colour = await extractArtistColor(imageUrl)
      // The fallback means the download or read failed: store nothing, so a later pass or night retries it (#349).
      if (colour === NO_COLOUR) return
      colours.set(r.artist_id, colour)
      const { error: writeErr } = await supabase.from("artists").update({ artist_color: colour }).eq("id", r.artist_id)
      if (writeErr) console.error(`[generate] color-update-fail id=${r.artist_id} err=${writeErr.message}`)
    } catch (err) {
      console.error(`[artist-pictures] colour task failed id=${r.artist_id}`, err instanceof Error ? err.message : err)
    }
  }, deadline)
  return colours
}

/**
 * Up to 300 artists with a picture but no colour (none stored, or the fallback stored before #349), in `id` order
 * from `start` and wrapping past it. Throws if a read fails.
 */
// shortcut: a colour that fails for good is retried every night; starting the 300 at a random id (and wrapping) keeps
// such rows from holding the front of the read forever. Upgrade to a "colour tried at" column if retries cost too much.
export async function readColourBacklog(supabase: Client, start = globalThis.crypto.randomUUID()): Promise<Array<{ id: string; image_url: string }>> {
  const backlog = () =>
    supabase.from("artists").select("id, image_url").or(`artist_color.is.null,artist_color.eq.${NO_COLOUR}`).not("image_url", "is", null).order("id", { ascending: true })
  const head = await backlog().gte("id", start).limit(MAX_COLOURS)
  if (head.error) throw new Error(`colour backlog read failed: ${head.error.message}`)
  const rows: Array<{ id: string; image_url: string }> = head.data ?? []
  if (rows.length < MAX_COLOURS) {
    const tail = await backlog().lt("id", start).limit(MAX_COLOURS - rows.length)
    if (tail.error) throw new Error(`colour backlog read failed: ${tail.error.message}`)
    rows.push(...(tail.data ?? []))
  }
  return rows
}

/** Nightly: pictures and cover colours for artists already stored without them. */
export async function backfillArtistPictures(supabase: Client, deadline: number): Promise<void> {
  try {
    const bare = await readAllRows<{ id: string }>(() => supabase.from("artists").select("id").is("image_url", null))
    let filled = 0
    for (let i = 0; i < bare.data.length && Date.now() < deadline; i += CHUNK) {
      filled += (await fillArtistPictures(supabase, bare.data.slice(i, i + CHUNK).map((a) => a.id))).size
    }

    const plain = await readColourBacklog(supabase)
    await inBatches(
      plain,
      async (a) => {
        const color = await extractArtistColor(a.image_url)
        // The fallback means the download or read failed: store nothing, so a later night retries.
        if (color === NO_COLOUR) return
        const { error } = await supabase.from("artists").update({ artist_color: color }).eq("id", a.id)
        if (error) console.error(`[artist-pictures] backfill colour write failed id=${a.id} err=${error.message}`)
      },
      deadline,
    )
    console.log(`[artist-pictures] imageless=${bare.data.length} filled=${filled}`)
  } catch (err) {
    console.error("[artist-pictures] backfill failed", err instanceof Error ? err.message : err)
  }
}
