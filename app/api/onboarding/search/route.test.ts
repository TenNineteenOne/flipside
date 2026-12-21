/** #175 F28: user input can't become a multi-char PostgREST wildcard. */
import { describe, it, expect, vi } from "vitest"
import { NextRequest } from "next/server"

const patterns: string[] = []
const chain = {
  select: () => chain,
  ilike: (_col: string, p: string) => { patterns.push(p); return chain },
  limit: async () => ({ data: cachedRows, error: null }),
}
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => ({ from: () => chain }) }))
vi.mock("@/lib/auth", () => ({ safeAuth: vi.fn(async () => ({ user: { id: "u1" } })) }))
const searchArtists = vi.hoisted(() => vi.fn(async (): Promise<unknown[]> => []))
vi.mock("@/lib/lastfm", () => ({ lastfm: { searchArtists } }))
let cachedRows: unknown[] = []

import { GET } from "./route"

describe("GET /api/onboarding/search ILIKE escaping", () => {
  it("escapes % _ \\ and maps * (PostgREST's %) to a single-char _", async () => {
    await GET(new NextRequest(`https://flipside.test/api/onboarding/search?q=${encodeURIComponent("*a%b_c\\d*")}`))
    expect(patterns).toEqual(["_a\\%b\\_c\\\\d_%"])
    expect(patterns[0].replace(/%$/, "")).not.toMatch(/\*/)
  })
})

describe("GET /api/onboarding/search when Last.fm fails (#284)", () => {
  const get = () => GET(new NextRequest("https://flipside.test/api/onboarding/search?q=radio"))

  it("answers 503, not an empty list that reads as 'no such artist'", async () => {
    cachedRows = []
    searchArtists.mockRejectedValueOnce(new Error("lastfm artist.search 503"))
    const res = await get()
    expect(res.status).toBe(503)
  })

  it("keeps cached hits and flags the answer as degraded", async () => {
    cachedRows = [{ id: "a1", spotify_id: null, name: "Radiohead", genres: [], popularity: 80, image_url: null }]
    searchArtists.mockRejectedValueOnce(new Error("lastfm artist.search 503"))
    const body = await (await get()).json()
    expect(body.degraded).toBe(true)
    expect(body.artists.map((a: { name: string }) => a.name)).toEqual(["Radiohead"])
    cachedRows = []
  })

  it("an empty Last.fm answer is still a normal empty list", async () => {
    cachedRows = []
    const res = await get()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ artists: [] })
  })
})
