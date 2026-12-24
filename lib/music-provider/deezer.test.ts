import { describe, it, expect, vi, afterEach, beforeEach } from "vitest"
import { searchDeezerTracksByArtist, fetchDeezerPreviewUrl } from "./deezer"
import { resetCalls, snapshotCalls } from "@/lib/metrics/api-call-counter"

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const dtrack = (id: number, preview: string | null) => ({
  id, title: `T${id}`, preview, duration: 30,
  album: { title: "Alb", cover_xl: "https://cdn-images.dzcdn.net/x.jpg", cover_big: "big" },
})

function stub(search: unknown, top?: unknown) {
  const f = vi.fn(async (url: string) => (url.includes("/search/artist") ? json(search) : json(top)))
  vi.stubGlobal("fetch", f)
  return f
}

describe("searchDeezerTracksByArtist", () => {
  beforeEach(() => resetCalls())
  afterEach(() => vi.unstubAllGlobals())

  it("picks the exact-name artist, not result[0], and maps to the proxy URL", async () => {
    const f = stub(
      { data: [{ id: 1, name: "Boards of Canada" }, { id: 2, name: "craven faults " }] },
      { data: [dtrack(10, "https://cdns-preview.dzcdn.net/a.mp3"), dtrack(11, "")] },
    )
    const out = await searchDeezerTracksByArtist("Craven Faults", 5)
    expect(f.mock.calls[1][0]).toContain("/artist/2/top?limit=5")
    expect(out).toEqual([
      {
        id: "10", spotifyTrackId: null, name: "T10", previewUrl: "/api/preview/deezer/10",
        durationMs: 30000, albumName: "Alb", albumImageUrl: "https://cdn-images.dzcdn.net/x.jpg", source: "deezer",
      },
    ])
    expect(snapshotCalls().deezer).toBe(2)
  })

  describe("accents", () => {
    const topOf = (f: ReturnType<typeof stub>) => f.mock.calls[1]?.[0] as string | undefined
    const top = { data: [dtrack(10, "https://cdns-preview.dzcdn.net/a.mp3")] }

    it("finds the accent-less spelling", async () => {
      const f = stub({ data: [{ id: 7, name: "Henryk Gorecki" }] }, top)
      expect(await searchDeezerTracksByArtist("Henryk Górecki")).toHaveLength(1)
      expect(topOf(f)).toContain("/artist/7/top")
    })
    it("finds it the other way round too", async () => {
      const f = stub({ data: [{ id: 7, name: "Ali Farka Touré" }] }, top)
      await searchDeezerTracksByArtist("Ali Farka Toure")
      expect(topOf(f)).toContain("/artist/7/top")
    })
    it("an exact match wins wherever it is in the list", async () => {
      for (const data of [
        [{ id: 1, name: "Gorecki" }, { id: 2, name: "Górecki" }],
        [{ id: 2, name: "Górecki" }, { id: 1, name: "Gorecki" }],
      ]) {
        const f = stub({ data }, top)
        await searchDeezerTracksByArtist("Górecki")
        expect(topOf(f)).toContain("/artist/2/top")
      }
    })
    it("keeps two artists that differ only by accents apart", async () => {
      const f = stub({ data: [{ id: 1, name: "Beyoncé" }, { id: 2, name: "Beyonce" }] }, top)
      await searchDeezerTracksByArtist("Beyonce")
      expect(topOf(f)).toContain("/artist/2/top")
    })
    it("still refuses a really different name, and letters that don't decompose", async () => {
      const f = stub({ data: [{ id: 1, name: "Gorecka" }, { id: 2, name: "Bjork" }] })
      expect(await searchDeezerTracksByArtist("Górecki")).toEqual([])
      expect(await searchDeezerTracksByArtist("Bjørk")).toEqual([])
      expect(f).toHaveBeenCalledTimes(2)
    })
  })

  it("takes a punctuation variant (#164)", async () => {
    const f = stub({ data: [{ id: 7, name: "Florence + The Machine" }] }, { data: [] })
    await searchDeezerTracksByArtist("Florence and the Machine")
    expect(f.mock.calls[1][0]).toContain("/artist/7/top")
  })

  it("no exact match is []", async () => {
    const f = stub({ data: [{ id: 1, name: "Boards of Canada" }] })
    expect(await searchDeezerTracksByArtist("Craven Faults")).toEqual([])
    expect(f).toHaveBeenCalledTimes(1)
  })

  it("a JSON error body (HTTP 200) is null", async () => {
    stub({ error: { type: "Exception", message: "Quota limit exceeded", code: 4 } })
    expect(await searchDeezerTracksByArtist("X")).toBeNull()
    stub({ data: [{ id: 1, name: "X" }] }, { error: { code: 4 } })
    expect(await searchDeezerTracksByArtist("X")).toBeNull()
  })

  it("http, network and parse failures are null", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 500 })))
    expect(await searchDeezerTracksByArtist("X")).toBeNull()
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("down") }))
    expect(await searchDeezerTracksByArtist("X")).toBeNull()
    vi.stubGlobal("fetch", vi.fn(async () => new Response("not json")))
    expect(await searchDeezerTracksByArtist("X")).toBeNull()
  })

  it("fetchDeezerPreviewUrl returns the fresh link or null", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ id: 5, preview: "https://cdns-preview-d.dzcdn.net/z.mp3" })))
    expect(await fetchDeezerPreviewUrl("5")).toBe("https://cdns-preview-d.dzcdn.net/z.mp3")
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: { code: 800 } })))
    expect(await fetchDeezerPreviewUrl("5")).toBeNull()
  })
})
