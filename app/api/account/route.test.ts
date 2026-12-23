/** The account delete's time budget. What it deletes and clears is in account.check.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const deletedAt: number[] = []
const row = { delete: () => row, update: () => row, eq: async () => (deletedAt.push(Date.now()), { error: null }) }
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => ({ from: () => row }) }))
vi.mock("@/lib/auth", () => ({ safeAuth: vi.fn(async () => ({ user: { id: "u1" } })), signOut: vi.fn(async () => {}) }))
vi.mock("@/lib/spotify/owner", () => ({ isPlaylistConfigured: () => true }))
/** How long the wait for a running playlist update takes. */
const waitMs = { value: 0 }
vi.mock("@/lib/playlist/lock", () => ({ claimTurn: async () => (await new Promise((r) => setTimeout(r, waitMs.value)), { keepAlive: async () => true, release: async () => {} }) }))
/** A clear that never ends (Spotify retrying). */
vi.mock("@/lib/playlist/assemble", () => ({ clearPlaylist: () => new Promise(() => {}) }))

import { DELETE } from "./route"

const call = () => DELETE(new Request("https://flipside.test/api/account", { method: "DELETE", headers: { origin: "https://flipside.test", host: "flipside.test" } }))

beforeEach(() => {
  deletedAt.length = 0
  waitMs.value = 0
  vi.useFakeTimers()
  vi.spyOn(console, "log").mockImplementation(() => {})
})
afterEach(() => vi.useRealTimers())

describe("DELETE /api/account", () => {
  it("a clear that never ends is given up on after 20 s", async () => {
    const t0 = Date.now()
    const done = call()
    await vi.advanceTimersByTimeAsync(20_000)
    expect((await done).status).toBe(200)
    expect(deletedAt[0] - t0).toBe(20_000)
  })

  it("after a long wait for a running update, the clear is cut short so the delete still has 10 s of maxDuration", async () => {
    waitMs.value = 100_000
    const t0 = Date.now()
    const done = call()
    await vi.advanceTimersByTimeAsync(120_000)
    expect((await done).status).toBe(200)
    expect(deletedAt[0] - t0).toBeLessThanOrEqual(110_000)
  })
})
