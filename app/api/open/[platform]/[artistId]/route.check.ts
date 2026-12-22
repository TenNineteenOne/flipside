// "Open in Apple Music" through the route on the real tables: the lookup uses the artist row's name (never ?name), is cached for the next click, and an unknown artist is a 404.
import { afterEach, expect, it, vi } from "vitest"
import { admin, call, cleanup, newUser } from "@/lib/feed-queue/check-kit"
import { GET } from "./route"

const itunesFetch = vi.hoisted(() => vi.fn())
vi.mock("@/lib/music-provider/itunes", () => ({ itunesFetch: (...a: unknown[]) => itunesFetch(...a), searchTracksByArtist: async () => [] }))

const made: string[] = []
afterEach(async () => {
  await admin.from("artist_external_links").delete().in("artist_id", made.splice(0)) // restricts the artist delete
  await cleanup()
  itunesFetch.mockReset()
})

const open = (id: string, query = "?name=Evil") => call(GET, "GET", `/api/open/apple_music/${id}${query}`, undefined, { platform: "apple_music", artistId: id })

it("looks up the artist row's name, not ?name, caches the answer, and the next click needs no lookup", async () => {
  const u = await newUser()
  const name = `${u.tag}-Radiohead`
  const { data, error } = await admin.from("artists").insert({ name, name_lower: name.toLowerCase() }).select("id").single()
  expect(error).toBeNull()
  const id = data!.id as string
  made.push(id)
  const url = "https://music.apple.com/us/artist/radiohead/1"
  itunesFetch.mockResolvedValue({ ok: true, data: { results: [{ artistId: 1, artistName: name, artistLinkUrl: url }] } })

  expect((await open(id)).status).toBe(302)
  expect(itunesFetch.mock.calls[0][0]).toContain(`term=${encodeURIComponent(name)}&`)
  expect((await admin.from("artist_external_links").select("apple_music_url").eq("artist_id", id)).data).toEqual([{ apple_music_url: url }])

  itunesFetch.mockClear()
  expect((await open(id)).status).toBe(302)
  expect(itunesFetch).not.toHaveBeenCalled()
})

it("404s an unknown artist id, calls iTunes for nobody and stores nothing", async () => {
  await newUser()
  const id = "22222222-2222-4222-8222-222222222222"
  expect(await open(id)).toEqual({ status: 404, body: { error: "Not found" } })
  expect(itunesFetch).not.toHaveBeenCalled()
  expect((await admin.from("artist_external_links").select("artist_id").eq("artist_id", id)).data).toEqual([])
})
