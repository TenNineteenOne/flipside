/** The Settings page on the real schema: what it shows of each source's stored taste, and that it reads no more. */
import { afterEach, expect, it } from "vitest"
import { admin, cleanup, kit, newUser } from "@/lib/feed-queue/check-kit"
import SettingsPage from "./page"

afterEach(cleanup)

const statuses = async () => {
  kit.clearCounts()
  const el = (await SettingsPage()) as { props: Record<string, unknown> }
  return { lastfm: el.props.initialLastfmStatus, statsfm: el.props.initialStatsfmStatus }
}
const liked = Array.from({ length: 300 }, (_, i) => ({ name: `artist ${i}`, plays: 500 - i, score: 10, genres: ["indie"] }))

it("shows each source's status from its stored taste, and never reads the favourites", async () => {
  const u = await newUser()
  expect(await statuses()).toEqual({ lastfm: null, statsfm: null })

  await admin.from("users").update({
    lastfm_taste: { at: "2026-12-01T00:00:00.000Z", count: 812, liked },
    statsfm_taste: { at: null, count: 0, liked: [], error: "private" },
  }).eq("id", u.id)
  const s = await statuses()
  expect(s).toEqual({ lastfm: { at: "2026-12-01T00:00:00.000Z", count: 812, error: undefined }, statsfm: { at: null, count: 0, error: "private" } })
  expect(Object.keys(s.lastfm as object)).toEqual(["at", "count", "error"])
  // The favourites lists run to tens of KB; the page needs only the status fields.
  for (const r of kit.requests.filter((r) => r.table === "users")) expect(r.query).not.toMatch(/(lastfm|statsfm)_taste(,|&|$)/)
})
