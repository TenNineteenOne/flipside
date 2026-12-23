import { describe, it, expect } from "vitest"
import { onboardingSettings } from "./onboarding-payload"

const base = { musicPlatform: "spotify" as const, weeklyPlaylist: false }

describe("onboardingSettings (#318)", () => {
  it("sends the chosen genres", () => {
    expect(onboardingSettings({ ...base, skip: false, genreTags: ["jazz"] }).selectedGenres).toEqual(["jazz"])
  })
  it("sends an empty list when none are chosen, so a retry clears genres the first try saved", () => {
    expect(onboardingSettings({ ...base, skip: false, genreTags: [] }).selectedGenres).toEqual([])
  })
  it("Skip sends an empty list even if genres are still ticked", () => {
    expect(onboardingSettings({ ...base, skip: true, genreTags: ["jazz"] }).selectedGenres).toEqual([])
  })
  it("the weekly playlist is sent only when on", () => {
    expect(onboardingSettings({ ...base, skip: false, genreTags: [] })).not.toHaveProperty("weeklyPlaylist")
    expect(onboardingSettings({ ...base, weeklyPlaylist: true, skip: false, genreTags: [] }).weeklyPlaylist).toBe(true)
  })
})
