/** The lock's heartbeat on a fake clock. What each outcome writes, on the real table: lock.check.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/cooldown", () => ({ claimCooldown: async () => "claimed" }))
const stamps: Array<string | null> = []
const db = { from: () => ({ update: (p: { playlist_requested_at: string | null }) => ({ eq: async () => (stamps.push(p.playlist_requested_at), { error: null }) }) }) } as never

import { claimTurn } from "./lock"

beforeEach(() => {
  stamps.length = 0
  vi.useFakeTimers()
})
afterEach(() => vi.useRealTimers())

const claim = async (stayAlive?: boolean) => {
  const t = await claimTurn(db, "u1", { wait: false, stayAlive })
  if (typeof t === "string") throw new Error(t)
  return t
}

describe("a turn that stays alive", () => {
  it("is stamped again before it ages past playlist/send's run (180 s), for as long as it runs", async () => {
    const t0 = Date.now()
    const turn = await claim(true)
    await vi.advanceTimersByTimeAsync(400_000)
    const ages = stamps.map((s) => Date.parse(s!) - t0)
    expect(ages[0]).toBeLessThan(180_000)
    for (let i = 1; i < ages.length; i++) expect(ages[i] - ages[i - 1]).toBeLessThan(180_000)
    expect(ages.at(-1)).toBeGreaterThan(400_000 - 180_000)
    await turn.release("done")
  })

  it("stops on release", async () => {
    const turn = await claim(true)
    await turn.release("done")
    await vi.advanceTimersByTimeAsync(400_000)
    expect(stamps).toEqual([null])
  })

  it("a turn without it is never stamped behind the caller's back", async () => {
    await claim()
    await vi.advanceTimersByTimeAsync(400_000)
    expect(stamps).toEqual([])
  })
})
