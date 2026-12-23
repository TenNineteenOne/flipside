import { describe, expect, it } from "vitest"
import type { Track } from "@/lib/music-provider/types"
import { normalizeName, pickMatch } from "./match"
import { latestWeekday, shareOf } from "./state"

const track = (id: string, name = `Song ${id}`): Track => ({
  id, name, previewUrl: "https://p/x", spotifyTrackId: null, durationMs: 1, albumName: "", albumImageUrl: null, source: "itunes",
})

describe("matching", () => {
  it("folds case, accents, punctuation and feat. credits, but keeps versions apart", () => {
    expect(normalizeName("Señorita (feat. X)")).toBe(normalizeName("SENORITA"))
    expect(normalizeName("Song feat. Y")).toBe("song")
    expect(normalizeName("A & B")).toBe("a and b")
    expect(normalizeName("Song (Live)")).not.toBe(normalizeName("Song"))
    expect(normalizeName("!!!")).toBe("!!!")
    expect(normalizeName("Dancing With Myself")).toBe("dancing with myself")
  })
  it("rejects the right title by another artist", () => {
    const c = { artistName: "Low", track: track("1", "Lies") }
    expect(pickMatch(c, [{ id: "x", name: "Lies", artists: [{ name: "Low Roar" }] }])).toBeNull()
  })
})

describe("weekly job timing", () => {
  it.each([
    ["2026-12-24T05:00:00Z", "2026-12-24"], // Thursday, midnight Eastern
    ["2026-12-24T03:59:00Z", "2026-12-17"], // still Wednesday evening there
    ["2026-12-30T23:59:00Z", "2026-12-24"],
    ["2027-07-01T04:00:00Z", "2027-07-01"],
  ])("the latest Thursday at %s is %s", (now, want) => {
    expect(latestWeekday(new Date(now), 4).toISOString()).toBe(`${want}T04:00:00.000Z`)
  })

  it("shares the users out over the hours left, and takes everyone on other days", () => {
    const at = (h: number, day = 24) => shareOf(10, new Date(Date.UTC(2026, 11, day, h, 59)), 4, 7)
    expect([at(5), at(6), at(7), at(9), at(5, 25)]).toEqual([4, 5, 10, 10, 10])
  })
})
