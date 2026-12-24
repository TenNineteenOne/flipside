import { describe, it, expect } from "vitest"
import { onboardingSettings } from "./onboarding-payload"

const base = { musicPlatform: "spotify" as const, weeklyPlaylist: false, sentGenres: false }

describe("onboardingSettings (#318)", () => {
  it("sends the chosen genres", () => {
    expect(onboardingSettings({ ...base, skip: false, genreTags: ["jazz"] }).selectedGenres).toEqual(["jazz"])
  })
  it("after a try that sent genres, sends an empty list when none are chosen or on Skip, so the retry clears them", () => {
    const again = { ...base, sentGenres: true }
    expect(onboardingSettings({ ...again, skip: false, genreTags: [] }).selectedGenres).toEqual([])
    expect(onboardingSettings({ ...again, skip: true, genreTags: ["jazz"] }).selectedGenres).toEqual([])
  })
  it("with none sent from this page, Skip or no pick leaves the genres out: a stale tab keeps the saved ones", () => {
    expect(onboardingSettings({ ...base, skip: true, genreTags: ["jazz"] })).not.toHaveProperty("selectedGenres")
    expect(onboardingSettings({ ...base, skip: false, genreTags: [] })).not.toHaveProperty("selectedGenres")
  })
  it("the weekly playlist is sent only when on", () => {
    expect(onboardingSettings({ ...base, skip: false, genreTags: [] })).not.toHaveProperty("weeklyPlaylist")
    expect(onboardingSettings({ ...base, weeklyPlaylist: true, skip: false, genreTags: [] }).weeklyPlaylist).toBe(true)
  })
})
