// The nightly preview warm-up against the real tables: whom it checks and what it stores, and that a page's finished outcomes are kept when a later step fails.
import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { admin, cleanup, countingClient, newUser, previewTrack, type U } from "@/lib/feed-queue/check-kit"
import { warmPreviews } from "./preview-warm"
import type { Track } from "@/lib/music-provider/types"

afterEach(cleanup)
beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => {}))

const DAY = 86_400_000
// The job looks at every artist made in the last 14 days, whoever's: a year from now, those are only this scenario's.
const NOW = () => Date.now() + 365 * DAY
const deezer = (): Track => ({ ...previewTrack("d"), id: "dz-1", previewUrl: "/api/preview/deezer/1", source: "deezer" })

async function world(): Promise<{ u: U; ids: Record<string, string>; names: string[] }> {
  const u = await newUser()
  const base = NOW()
  const specs = [["Has Row", 1], ["Fresh Pos", 2], ["Fresh Neg", 3], ["Fresh Fail", 4], ["Too Old", 30]] as const
  const rows = specs.map(([key, days]) => ({ id: randomUUID(), name: `${u.tag}-${key}`, name_lower: `${u.tag}-${key}`.toLowerCase(), created_at: new Date(base - days * DAY).toISOString() }))
  const { error } = await admin.from("artists").insert(rows)
  if (error) throw new Error(error.message)
  const ids = Object.fromEntries(specs.map(([key], i) => [key, rows[i].id]))
  await admin.from("artist_tracks_cache").insert({ artist_id: ids["Has Row"], tracks: [previewTrack("had")], source: "itunes" })
  return { u, ids, names: specs.map(([key]) => `${u.tag}-${key}`) }
}
const sourceOf = async (id: string) => (await admin.from("artist_tracks_cache").select("source").eq("artist_id", id).maybeSingle()).data?.source

describe("warmPreviews", () => {
  it("checks only recent artists without a cache row, stores each outcome, never caches a failure, and paces its lookups", async () => {
    const { u, ids } = await world()
    const asked: string[] = []
    const sleeps: number[] = []
    const r = await warmPreviews(countingClient(), {
      search: async (name) => (asked.push(name), name === `${u.tag}-Fresh Pos` ? [deezer()] : name === `${u.tag}-Fresh Neg` ? [] : null),
      deadline: NOW() + 20_000,
      now: NOW,
      sleep: async (ms) => void sleeps.push(ms),
    })
    expect(asked.map((n) => n.slice(u.tag.length + 1))).toEqual(["Fresh Pos", "Fresh Neg", "Fresh Fail"]) // newest first; no Has Row, no Too Old
    expect(r).toEqual({ checked: 3, positive: 1, negative: 1, failed: 1 })
    expect(sleeps).toEqual([4000, 4000])
    expect([await sourceOf(ids["Fresh Pos"]), await sourceOf(ids["Fresh Neg"]), await sourceOf(ids["Fresh Fail"]), await sourceOf(ids["Too Old"])]).toEqual(["deezer", "none", undefined, undefined])
    expect(await sourceOf(ids["Has Row"])).toBe("itunes") // left as it was
  })

  it("an error mid-page does not throw and the page's finished outcomes are still stored", async () => {
    const { ids } = await world()
    let n = 0
    const r = await warmPreviews(countingClient(), {
      search: async () => [deezer()],
      deadline: NOW() + 20_000,
      now: NOW,
      sleep: async () => {
        if (++n === 2) throw new Error("boom")
      },
    })
    expect(r.checked).toBe(2)
    expect(await sourceOf(ids["Fresh Pos"])).toBe("deezer")
    expect(await sourceOf(ids["Fresh Neg"])).toBe("deezer")
    expect(await sourceOf(ids["Fresh Fail"])).toBeUndefined()
  })
})
