import { describe, it, expect, vi } from "vitest"
import { createElement } from "react"
import { renderToString } from "react-dom/server"
import { HistoryClient, withoutVerdict } from "./history-client"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }))

function entry(id: string, seenAt: string) {
  return {
    artist_id: id,
    artist_data: { id, name: `Artist ${id}`, genres: [], imageUrl: null, popularity: 0 },
    score: 0,
    why: { sourceArtists: [], genres: [] },
    artist_color: null,
    seen_at: seenAt,
    dismissed: false,
    signal: "thumbs_up" as const,
    bookmarked: false,
  }
}

describe("#175 F12 history hydration", () => {
  it("server render contains no clock- or timezone-dependent time text", () => {
    const html = renderToString(
      createElement(HistoryClient, {
        history: [entry("a", new Date(Date.now() - 5 * 60_000).toISOString()), entry("b", "2026-01-15T03:00:00Z")],
      }),
    )
    expect(html).toContain("Artist a")
    expect(html).not.toMatch(/\dm ago|just now|Jan 1[45]/)
  })

  it("server render has no clock-dependent period labels", () => {
    const html = renderToString(
      createElement(HistoryClient, { history: [entry("a", new Date().toISOString()), entry("b", "2026-01-15T03:00:00Z")] }),
    )
    expect(html).not.toMatch(/Today|Yesterday|Earlier this week|Older/)
  })

  it("Load more shows even when no row is loaded, and counts carry + while more remain", () => {
    const empty = renderToString(createElement(HistoryClient, { history: [], hasMore: true }))
    expect(empty).toContain("Load more")
    const some = renderToString(createElement(HistoryClient, { history: [entry("a", new Date().toISOString())], hasMore: true }))
    expect(some).toMatch(/1<!-- -->\+/)
  })
})

describe("Return to feed, the verdict gone but the dismiss failed", () => {
  it("relabels the row as the server holds it: Dismissed when skip_at lies under the verdict, else Unrated", () => {
    expect(withoutVerdict({ signal: "thumbs_up", dismissed: true }).signal).toBe("dismissed")
    expect(withoutVerdict({ signal: "thumbs_down", dismissed: false }).signal).toBe("skip")
    expect(withoutVerdict({ signal: "thumbs_up" }).signal).toBe("skip")
  })
})

describe("#248 one name per action", () => {
  it("labels rows and filters with the Feed's words: Less, Unrated, Dismissed", () => {
    const at = new Date().toISOString()
    const rows = (["thumbs_down", "skip", "dismissed"] as const).map((signal, i) => ({ ...entry(String(i), at), signal }))
    const html = renderToString(createElement(HistoryClient, { history: rows })).replaceAll("<!-- -->", "")
    for (const label of [">Less like this<", ">Unrated<", ">Dismissed<", ">Less<", 'title="Change to Less like this"']) expect(html).toContain(label)
    expect(html).not.toMatch(/Passed|Skipped/)
  })
})
