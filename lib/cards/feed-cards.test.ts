import { describe, it, expect } from "vitest"
import { assembleFeedCards, interleave, loadFeedCards, type CardRow } from "./feed-cards"
import { liftArtistColor } from "./card-artist"
import { resolveArtistColor, stringToVibrantHex } from "@/lib/color-utils"
import type { Track } from "@/lib/music-provider/types"
import { parsePostgrestList } from "@/lib/recommendation/__fixtures__/fake-supabase"

function track(id: string, previewUrl: string | null = `https://p/${id}.m4a`): Track {
  return { id, spotifyTrackId: null, name: id, previewUrl, durationMs: 1, albumName: "A", albumImageUrl: null, source: "itunes" }
}

function row(id: string, data: Record<string, unknown> = {}, why: unknown = { sourceArtists: [], genres: [] }): CardRow {
  return {
    artist_id: id,
    artist_data: { id, name: `N-${id}`, genres: ["g"], imageUrl: null, popularity: 10, topTracks: [track(`${id}t`)], ...data },
    why,
  }
}

describe("assembleFeedCards", () => {
  it("lifts artist_data.artist_color to artistColor (null when absent)", () => {
    const [a, b] = assembleFeedCards([row("a", { artist_color: "#123456" }), row("b")], new Map())
    expect(a.artistColor).toBe("#123456")
    expect(b.artistColor).toBeNull()
  })

  it("falls back to artist_tracks_cache when no previews are baked", () => {
    const cached = [track("c1")]
    const [card] = assembleFeedCards([row("a", { topTracks: [] })], new Map([["a", cached]]))
    expect(card.topTracks).toBe(cached)
  })

  it("prefers baked previews over the tracks cache", () => {
    const [card] = assembleFeedCards([row("a")], new Map([["a", [track("other")]]]))
    expect(card.topTracks[0].id).toBe("at")
  })

  it("drops cards with no playable preview and rows missing id/name", () => {
    const cards = assembleFeedCards(
      [
        row("dead", { topTracks: [track("x", null)] }),
        row("none", { topTracks: undefined }),
        row("noname", { name: undefined }),
        row("ok"),
      ],
      new Map(),
    )
    expect(cards.map((c) => c.id)).toEqual(["ok"])
  })

  it("interleaves by primary source artist", () => {
    const why = (s: string) => ({ sourceArtists: [s], genres: [] })
    const cards = interleave(assembleFeedCards(
      [row("a1", {}, why("A")), row("a2", {}, why("A")), row("b1", {}, why("B")), row("c1", {}, null)],
      new Map(),
    ))
    expect(cards.map((c) => c.id)).toEqual(["a1", "b1", "c1", "a2"])
    expect(cards[2].why).toEqual({ sourceArtists: [], genres: [] })
  })

  it("carries a stored why.outsideUsual onto the card (far picks, #205)", () => {
    const [far, plain] = assembleFeedCards(
      [row("f", {}, { sourceArtists: ["x"], genres: [], outsideUsual: "dutch black metal" }), row("p", {}, { sourceArtists: ["y"], genres: [], outsideUsual: 5 })],
      new Map(),
    )
    expect(far.why.outsideUsual).toBe("dutch black metal")
    expect(plain.why).not.toHaveProperty("outsideUsual")
  })
})

/** A client that answers the two reads loadFeedCards makes: `artists` (Spotify IDs) and the tracks cache (`asked` collects its ids). */
const clientWith = (artists: { id: string; spotify_id: string | null }[] = [], asked: string[][] = []) =>
  ({
    from: (table: string) => ({
      select: () => {
        const read = async (ids: string[]) => {
          if (table === "artists") return { data: artists.filter((a) => ids.includes(a.id)) }
          asked.push(ids)
          return { data: ids.map((artist_id) => ({ artist_id, tracks: [track(`${artist_id}c`)] })) }
        }
        return { in: (_c: string, ids: string[]) => read(ids), filter: (_c: string, _op: string, list: string) => read(parsePostgrestList(list) ?? []) }
      },
    }),
  }) as unknown as Parameters<typeof loadFeedCards>[0]

describe("loadFeedCards", () => {
  it("reads the tracks cache only for rows without baked previews", async () => {
    const asked: string[][] = []
    const client = clientWith([], asked)
    expect(await loadFeedCards(client, [row("a"), row("b")])).toHaveLength(2)
    expect(asked).toEqual([])
    const cards = await loadFeedCards(client, [row("a"), row("b", { topTracks: [] })])
    expect(asked).toEqual([["b"]])
    expect(cards.find((c) => c.id === "b")?.topTracks[0].id).toBe("bc")
  })

  it("gives a card the Spotify ID the artist got after the card was written (#250)", async () => {
    const client = clientWith([{ id: "a", spotify_id: "found-later" }, { id: "b", spotify_id: null }])
    const cards = await loadFeedCards(client, [row("a", { spotifyId: null }), row("b"), row("c", { spotifyId: "baked" })])
    expect(cards.map((c) => c.spotifyId)).toEqual(["found-later", null, "baked"])
  })
})

describe("colour rules", () => {
  it("liftArtistColor ignores non-string values", () => {
    expect(liftArtistColor({ artist_color: 5 })).toBeNull()
    expect(liftArtistColor(null)).toBeNull()
  })

  it("the #8b5cf6 sentinel and null both resolve to the name hash", () => {
    expect(resolveArtistColor("#8b5cf6", "X")).toBe(stringToVibrantHex("X"))
    expect(resolveArtistColor(null, "X")).toBe(stringToVibrantHex("X"))
    expect(resolveArtistColor("#abcdef", "X")).toBe("#abcdef")
  })
})
