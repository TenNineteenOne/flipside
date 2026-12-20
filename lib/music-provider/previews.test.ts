import { describe, it, expect, vi, beforeEach } from "vitest"
import type { Track } from "./types"

const h = vi.hoisted(() => ({ it: vi.fn(), dz: vi.fn() }))
vi.mock("./itunes", () => ({ searchTracksByArtist: h.it }))
vi.mock("./deezer", () => ({ searchDeezerTracksByArtist: h.dz }))
import { searchPreviews } from "./previews"

const t = (source: Track["source"]): Track => ({
  id: "1", spotifyTrackId: null, name: "n", previewUrl: "u", durationMs: 1, albumName: "", albumImageUrl: null, source,
})
const IT = [t("itunes")]
const DZ = [t("deezer")]

describe("searchPreviews result rules", () => {
  beforeEach(() => vi.resetAllMocks())

  it.each([
    ["iTunes tracks win, Deezer not asked", IT, DZ, IT, false],
    ["iTunes null, Deezer tracks", null, DZ, DZ, true],
    ["iTunes [], Deezer tracks", [], DZ, DZ, true],
    ["iTunes [], Deezer []", [], [], [], true],
    ["iTunes [], Deezer null: iTunes's answer stands", [], null, [], true],
    ["iTunes null, Deezer []", null, [], [], true],
    ["both null", null, null, null, true],
  ])("%s", async (_n, it, dz, want, asksDeezer) => {
    h.it.mockResolvedValue(it)
    h.dz.mockResolvedValue(dz)
    expect(await searchPreviews("A")).toEqual(want)
    expect(h.dz).toHaveBeenCalledTimes(asksDeezer ? 1 : 0)
  })
})
