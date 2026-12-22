/** #349: one `.in()` chunk of uuids, as supabase-js sends it, stays well inside hosted Supabase's 16 KB URL-and-headers limit. */
import { randomUUID } from "node:crypto"
import { createClient } from "@supabase/supabase-js"
import { expect, it } from "vitest"
import { IN_CHUNK } from "./in-chunk"

it("a full chunk of uuids makes a URL under 12 KB, leaving room for the headers", async () => {
  let url = ""
  const fetch = async (input: string | URL | Request) => ((url = String(input)), Response.json([]))
  const client = createClient("https://abcdefghijklmnopqrst.supabase.co", "key", { global: { fetch } })
  // The widest select a chunked read sends today (app/(app)/saved/page.tsx).
  await client.from("artists").select("id, spotify_id, name, genres, image_url, artist_color").in("id", Array.from({ length: IN_CHUNK }, randomUUID))
  expect(url).toContain("id=in.")
  expect(url.length).toBeLessThan(12_000)
})
