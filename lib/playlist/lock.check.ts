// The playlist lock on the real `users` table, at its interface: claim (waiting or not), keep alive, release with an
// outcome. Which outcome each route picks is in playlist.check.ts; here, what each outcome leaves behind.
import { afterEach, describe, expect, it } from "vitest"
import { admin, cleanup, newUser } from "@/lib/feed-queue/check-kit"
import { claimTurn, type PlaylistTurn } from "./lock"

afterEach(cleanup)

const stampOf = async (id: string) => (await admin.from("users").select("playlist_requested_at").eq("id", id).single()).data!.playlist_requested_at as string | null
const ageOf = async (id: string) => Date.now() - Date.parse((await stampOf(id))!)
const claimed = (t: Awaited<ReturnType<typeof claimTurn>>): PlaylistTurn => {
  if (typeof t === "string") throw new Error(`not claimed: ${t}`)
  return t
}

describe("playlist lock", () => {
  it("one turn at a time: a claim without waiting is busy at once while a turn runs", async () => {
    const u = await newUser()
    claimed(await claimTurn(admin, u.id, { wait: false }))
    expect(await ageOf(u.id)).toBeLessThan(5_000)
    const began = Date.now()
    expect(await claimTurn(admin, u.id, { wait: false })).toBe("busy")
    expect(Date.now() - began).toBeLessThan(1_000)
  })

  it("a claim that waits gets the turn once the running one is released", async () => {
    const u = await newUser()
    const first = claimed(await claimTurn(admin, u.id, { wait: true }))
    setTimeout(() => void first.release("done"), 2_000)
    const began = Date.now()
    claimed(await claimTurn(admin, u.id, { wait: true }))
    expect(Date.now() - began).toBeGreaterThanOrEqual(1_500)
  })

  it("done: free at once, and null, so first in the weekly job's queue", async () => {
    const u = await newUser()
    await claimed(await claimTurn(admin, u.id, { wait: false })).release("done")
    expect(await stampOf(u.id)).toBeNull()
    claimed(await claimTurn(admin, u.id, { wait: false }))
  })

  it("failed: free at once, but dated past the lock, so behind those never tried and those done", async () => {
    const [failed, fresh, done] = [await newUser(), await newUser(), await newUser()]
    await claimed(await claimTurn(admin, failed.id, { wait: false })).release("failed")
    await claimed(await claimTurn(admin, done.id, { wait: false })).release("done")
    const age = await ageOf(failed.id)
    expect(age).toBeGreaterThan(10 * 60_000)
    expect(age).toBeLessThan(11 * 60_000)
    // The weekly job's order.
    const { data } = await admin.from("users").select("id").in("id", [failed.id, fresh.id, done.id]).order("playlist_requested_at", { ascending: true, nullsFirst: true })
    expect(data!.map((r) => r.id).at(-1)).toBe(failed.id)
    claimed(await claimTurn(admin, failed.id, { wait: false }))
  })

  it("back off: held for the rest of the lock, but stale, so a waiting claim does not wait for it", async () => {
    const u = await newUser()
    await claimed(await claimTurn(admin, u.id, { wait: false })).release("back off")
    const age = await ageOf(u.id)
    expect(age).toBeGreaterThan(180_000)
    expect(age).toBeLessThan(10 * 60_000)
    expect(await claimTurn(admin, u.id, { wait: false })).toBe("busy")
    const began = Date.now()
    expect(await claimTurn(admin, u.id, { wait: true })).toBe("busy")
    expect(Date.now() - began).toBeLessThan(2_000)
  })

  it("keep alive stamps the lock again, so a long turn never looks stale", async () => {
    const u = await newUser()
    const turn = claimed(await claimTurn(admin, u.id, { wait: false }))
    await admin.from("users").update({ playlist_requested_at: new Date(Date.now() - 200_000).toISOString() }).eq("id", u.id)
    expect(await turn.keepAlive()).toBe(true)
    expect(await ageOf(u.id)).toBeLessThan(5_000)
  })

  it("a deleted account: gone to a claim that waits, busy to one that does not", async () => {
    const u = await newUser()
    await admin.from("users").delete().eq("id", u.id)
    expect(await claimTurn(admin, u.id, { wait: true })).toBe("gone")
    expect(await claimTurn(admin, u.id, { wait: false })).toBe("busy")
  })
})
