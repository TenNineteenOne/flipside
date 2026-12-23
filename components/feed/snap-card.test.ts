import { describe, expect, it, vi } from "vitest"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }))

import type { CardArtist } from "@/lib/cards/card-artist"
import type { FeedTriage } from "@/lib/hooks/use-feed-triage"
import { sameCard } from "./snap-card"

const track = (id: string) => ({ id, spotifyTrackId: null, name: id, previewUrl: `https://a.example/${id}.m4a`, durationMs: 1, albumName: "", albumImageUrl: null, source: "itunes" as const })
const a: CardArtist = { id: "a", name: "A", spotifyId: null, genres: [], imageUrl: null, popularity: 1, artistColor: null, why: { sourceArtists: [], genres: [] }, topTracks: [track("a1"), track("a2")] }
const fn = () => {}
const base: Record<string, unknown> = {
  signals: new Map(), savedIds: new Set<string>(), isPlaying: () => false, isCurrentTrack: () => false, musicPlatform: "spotify",
  artistLink: fn, share: fn, judge: fn, togglePlay: fn, playTrack: fn, save: fn,
}
const card = (over: Record<string, unknown> = {}) => ({ a, triage: { ...base, ...over } as unknown as FeedTriage })

describe("sameCard (SnapCard's memo)", () => {
  it("skips a render for another artist's verdict, save or playback", () => {
    expect(sameCard(card(), card({ signals: new Map([["b", "thumbs_up"]]), savedIds: new Set(["b"]), isPlaying: (x: CardArtist) => x.id === "b" }))).toBe(true)
  })
  it("renders again for this artist's verdict, save, playback, current track or platform", () => {
    expect(sameCard(card(), card({ signals: new Map([["a", "thumbs_up"]]) }))).toBe(false)
    expect(sameCard(card(), card({ savedIds: new Set(["a"]) }))).toBe(false)
    expect(sameCard(card(), card({ isPlaying: (x: CardArtist) => x.id === "a" }))).toBe(false)
    expect(sameCard(card(), card({ isCurrentTrack: (_: CardArtist, t: { id: string }) => t.id === "a2" }))).toBe(false)
    expect(sameCard(card(), card({ musicPlatform: "apple" }))).toBe(false)
  })
  it("renders again when an action it calls is a new function", () => {
    for (const k of ["artistLink", "share", "judge", "togglePlay", "playTrack", "save"] as const) {
      expect(sameCard(card(), card({ [k]: () => {} }))).toBe(false)
    }
  })
  it("renders again for a new artist object or a changed eager / enter", () => {
    expect(sameCard(card(), { ...card(), a: { ...a } })).toBe(false)
    expect(sameCard(card(), { ...card(), eager: true })).toBe(false)
    expect(sameCard(card(), { ...card(), enter: true })).toBe(false)
  })
})
