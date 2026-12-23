import { describe, it, expect, vi } from "vitest"
import { renderToString } from "react-dom/server"
import { SavedClient, type SavedArtistRow } from "./saved-client"

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }))

const row = (n: number): SavedArtistRow => ({ artistId: `a${n}`, name: `Artist ${n}`, genres: [], imageUrl: null, artistColor: null })
const sub = (n: number) => renderToString(<SavedClient artists={Array.from({ length: n }, (_, i) => row(i))} musicPlatform="spotify" />).match(/class="sub">(.*?)<\/span>/)?.[1].replaceAll("<!-- -->", "")

describe("SavedClient count (#259)", () => {
  it("says '1 artist' for one save and 'N artists' otherwise", () => {
    expect(sub(1)).toBe("1 artist")
    expect(sub(2)).toBe("2 artists")
    expect(sub(0)).toBe("0 artists")
  })
})
