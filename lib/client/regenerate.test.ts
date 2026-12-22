import { describe, it, expect, vi } from "vitest"
import { createRegenerate } from "./regenerate"
import type { GenerateResult } from "./feed-generation"
import { FEED_SIZE } from "@/lib/feed/list"

const result = (kind: GenerateResult["kind"], status: number, ok = status >= 200 && status < 300): GenerateResult => ({ kind, status, ok, body: {} })
const READY = result("ready", 200)
const DROPPED = result("error", 0)
const art = (id: string) => ({ id })

/** The Feed with 3 unrated old cards (o1-o3) and one rated (r1) on screen. */
function feed(r: GenerateResult | null, list: Array<{ id: string }> | null, o: { alive?: boolean } = {}) {
  const calls: string[] = []
  const d = {
    requestMore: vi.fn(async () => r),
    alive: () => o.alive ?? true,
    fetchList: vi.fn(async () => list),
    shownIds: () => ["r1", "o1", "o2", "o3"],
    ratedIds: () => ["r1"],
    toast: vi.fn((m: string) => void calls.push(`toast ${m}`)),
    signIn: vi.fn(() => void calls.push("signIn")),
    swap: vi.fn((f: Array<{ id: string }>) => void calls.push(`swap ${f.map((a) => a.id)}`)),
    wait: vi.fn((seen: string[], target: number) => void calls.push(`wait ${seen} ${target}`)),
    refresh: vi.fn(() => void calls.push("refresh")),
    sendPlaylist: vi.fn((ids?: string[]) => void calls.push(`playlist ${ids ?? "server"}`)),
  }
  return { d, calls, run: (choice: "only" | "both" = "only") => createRegenerate(d)(choice) }
}

describe("regenerate", () => {
  it("a finished run with a new list swaps it in, refreshes, and 'both' sends the playlist with the rated cards", async () => {
    const f = feed(READY, [art("n1"), art("n2")])
    await f.run("both")
    expect(f.calls).toEqual(["swap n1,n2", "refresh", "playlist n1,n2,r1"])
  })

  it("a finished run whose list is empty waits for it, keeping every card (rated ones count as shown)", async () => {
    const f = feed(READY, [])
    await f.run()
    expect(f.calls).toEqual([`wait r1 ${1 + FEED_SIZE}`, "refresh"])
  })

  it("nothing new: the cards stay, the toast says so, and 'both' says the playlist wasn't updated either", async () => {
    const f = feed(result("empty", 200), [art("n1")])
    await f.run()
    expect(f.calls).toEqual(["toast No new artists found. Try adding genres or artists in Settings."])
    const g = feed(result("empty", 200), [])
    await g.run("both")
    expect(g.calls).toEqual(["toast No new artists found. Try adding genres or artists in Settings. Your playlist wasn't updated."])
    expect(g.d.fetchList).not.toHaveBeenCalled()
  })

  it("a lost request whose list is still the old, full queue is provisional: no swap, and the poller waits for ids it has not seen", async () => {
    const f = feed(DROPPED, [art("o1"), art("o2"), art("o3")])
    await f.run("both")
    expect(f.calls).toEqual([`wait r1,o1,o2,o3 ${4 + FEED_SIZE}`, "refresh"]) // target above what is shown: never stops at once
    expect(f.d.swap).not.toHaveBeenCalled()
    expect(f.d.sendPlaylist).not.toHaveBeenCalled() // "both": the toast says it
  })

  it("a finished run's list is the answer even when it only holds ids already on screen", async () => {
    const f = feed(READY, [art("o1"), art("o2")])
    await f.run()
    expect(f.calls).toEqual(["swap o1,o2", "refresh"])
  })

  it("a lost request whose list holds only new artists swaps it in", async () => {
    const f = feed(DROPPED, [art("n1"), art("n2")])
    await f.run()
    expect(f.calls).toEqual(["swap n1,n2", "refresh"])
  })

  it("a lost request with an unreadable list keeps the cards, waits, and does not refresh (offline that reloads to a blank page)", async () => {
    const f = feed(DROPPED, null)
    await f.run()
    expect(f.calls).toEqual([`wait r1,o1,o2,o3 ${4 + FEED_SIZE}`])
  })

  it("a failed run (429, 500) does nothing more; 401 signs in; a left Feed does nothing, but 'both' still updates the playlist", async () => {
    for (const r of [result("cooldown", 429, false), result("error", 500, false)]) {
      const f = feed(r, [art("n1")])
      await f.run()
      expect(f.calls).toEqual([])
      expect(f.d.fetchList).not.toHaveBeenCalled()
    }
    const u = feed(result("unauthorized", 401, false), [])
    await u.run()
    expect(u.calls).toEqual(["signIn"])
    const gone = feed(READY, [art("n1")], { alive: false })
    await gone.run("both")
    expect(gone.calls).toEqual(["playlist server"])
    const none = feed(null, [])
    await none.run()
    expect(none.calls).toEqual([])
  })

  it("the list is read, and the Feed left meanwhile: nothing is swapped", async () => {
    let alive = true
    const f = feed(READY, [art("n1")])
    const d = { ...f.d, alive: () => alive, fetchList: vi.fn(async () => { alive = false; return [art("n1")] }) }
    await createRegenerate(d)("only")
    expect(f.calls).toEqual([])
  })

  it("a 2xx with nothing written yet but the build still running (in-flight) is provisional, like a lost request: the old queue is never swapped in", async () => {
    const f = feed(result("in-flight", 200), [art("o1"), art("o2"), art("o3")])
    await f.run("both")
    expect(f.calls).toEqual([`wait r1,o1,o2,o3 ${4 + FEED_SIZE}`, "refresh", "playlist server"]) // the server's Feed, not the old ids
  })

  it("a lost request whose list is half written (new ids beside the old unrated cards) is still provisional", async () => {
    const f = feed(DROPPED, [art("o1"), art("o2"), art("o3"), art("n1")])
    await f.run()
    expect(f.calls).toEqual([`wait r1,o1,o2,o3,n1 ${5 + FEED_SIZE}`, "refresh"])
    const g = feed(DROPPED, [art("n1"), art("r1")]) // a rated card in the list is not one the build sets aside
    await g.run()
    expect(g.calls).toEqual(["swap n1,r1", "refresh"])
  })

  it("'both' and the Feed left while the list is read: the playlist is still sent", async () => {
    let alive = true
    const f = feed(READY, [art("n1")])
    const d = { ...f.d, alive: () => alive, fetchList: vi.fn(async () => { alive = false; return [art("n1")] }) }
    await createRegenerate(d)("both")
    expect(f.calls).toEqual(["playlist server"])
  })
})
