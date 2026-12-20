import { describe, it, expect, vi, afterEach } from "vitest"
import { searchDeezerTracksByArtist, fetchDeezerPreviewUrl } from "./deezer"

// Own file: the breaker is module-global, and this test leaves it open.
const json = (body: unknown) => new Response(JSON.stringify(body))

describe("deezer breaker", () => {
  afterEach(() => vi.unstubAllGlobals())

  it("code 800 (no data) is a miss that never trips the breaker; quota (code 4) does", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: { type: "DataException", code: 800 } })))
    for (let i = 0; i < 8; i++) expect(await searchDeezerTracksByArtist("X")).toEqual([])
    const f = vi.fn(async () => json({ error: { type: "Exception", code: 4 } }))
    vi.stubGlobal("fetch", f)
    for (let i = 0; i < 5; i++) expect(await searchDeezerTracksByArtist("X")).toBeNull()
    expect(f).toHaveBeenCalledTimes(5)
    expect(await searchDeezerTracksByArtist("X")).toBeNull() // breaker open: no fetch
    expect(f).toHaveBeenCalledTimes(5)
    // playback bypasses the open breaker
    vi.stubGlobal("fetch", vi.fn(async () => json({ preview: "https://cdns-preview-a.dzcdn.net/a.mp3" })))
    expect(await fetchDeezerPreviewUrl("5")).toBe("https://cdns-preview-a.dzcdn.net/a.mp3")
  })
})
