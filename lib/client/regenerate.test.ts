import { describe, it, expect, vi } from "vitest"
import { createRegenerate } from "./regenerate"
import type { GenerateResult } from "./feed-generation"
import { FEED_SIZE } from "@/lib/feed/list"

const result = (kind: GenerateResult["kind"], status: number, ok = status >= 200 && status < 300): GenerateResult => ({ kind, status, ok, body: {} })
const READY = result("ready", 200)
const DROPPED = result("error", 0)
const art = (id: string) => ({ id })

/** The Feed with 3 unrated old cards (o1-o3) and one rated (r1) on screen. */
/** `stamp`: the list's builtAt and the server's now, as offsets in ms from the press on the server's clock (which runs 1 h ahead of this one). */
function feed(r: GenerateResult | null, list: Array<{ id: string }> | null, o: { alive?: boolean; stamp?: { builtAt: number | null; now: number } } = {}) {
  const calls: string[] = []
  let idleAfterWait: (() => void) | undefined
  const PRESS = 1_000_000_000_000
  const SKEW = 3_600_000
  let clock = PRESS
  const iso = (offset: number) => new Date(PRESS + SKEW + offset).toISOString()
  const d = {
    requestMore: vi.fn(async () => r),
    alive: () => o.alive ?? true,
    clock: () => clock,
    fetchList: vi.fn(async () => {
      if (o.stamp) clock = PRESS + o.stamp.now
      return list && { list, ...(o.stamp && { builtAt: o.stamp.builtAt === null ? null : iso(o.stamp.builtAt), now: iso(o.stamp.now) }) }
    }),
    shownIds: () => ["r1", "o1", "o2", "o3"],
    ratedIds: () => ["r1"],
    toast: vi.fn((m: string) => void calls.push(`toast ${m}`)),
    signIn: vi.fn(() => void calls.push("signIn")),
    swap: vi.fn((f: Array<{ id: string }>) => void calls.push(`swap ${f.map((a) => a.id)}`)),
    wait: vi.fn((seen: string[], target: number, idle?: () => void) => {
      calls.push(`wait ${seen} ${target}`)
      idleAfterWait = idle
    }),
    refresh: vi.fn(() => void calls.push("refresh")),
    sendPlaylist: vi.fn((ids?: string[]) => void calls.push(`playlist ${ids ?? "server"}`)),
  }
  /** The poller stopped with nothing new: what `wait` was given for that (none: nothing to do). */
  const idle = async () => {
    idleAfterWait?.()
    await new Promise((r) => setTimeout(r, 0))
  }
  return { d, calls, idle, idler: () => idleAfterWait, run: (choice: "only" | "both" = "only") => createRegenerate(d)(choice) }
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

  it("a lost request whose list holds new artists swaps it in", async () => {
    const f = feed(DROPPED, [art("n1"), art("o1")])
    await f.run()
    expect(f.calls).toEqual(["swap n1,o1", "refresh"])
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
    const d = { ...f.d, alive: () => alive, fetchList: vi.fn(async () => { alive = false; return { list: [art("n1")] } }) }
    await createRegenerate(d)("only")
    expect(f.calls).toEqual([])
  })

  it("'both' and the Feed left while the list is read: the playlist is still sent", async () => {
    let alive = true
    const f = feed(READY, [art("n1")])
    const d = { ...f.d, alive: () => alive, fetchList: vi.fn(async () => { alive = false; return { list: [art("n1")] } }) }
    await createRegenerate(d)("both")
    expect(f.calls).toEqual(["playlist server"])
  })

  it("an in-flight answer (count 0) whose build set nothing aside keeps the old queue: provisional, and \"both\" sends the server's Feed", async () => {
    const f = feed({ ...result("in-flight", 200), body: { count: 0, pending: true }, replaced: false }, [art("o1"), art("o2"), art("o3")])
    await f.run("both")
    expect(f.calls).toEqual([`wait r1,o1,o2,o3 ${4 + FEED_SIZE}`, "refresh", "playlist server"])
  })

  it("an in-flight answer (count 0) whose build set the old queue aside is the new Feed, though it re-picked cards on screen", async () => {
    const f = feed({ ...result("in-flight", 200), body: { count: 0, pending: true }, replaced: true }, [art("o1"), art("o2")])
    await f.run("both")
    expect(f.calls).toEqual(["swap o1,o2", "refresh", "playlist o1,o2,r1"])
  })

  it("a lost request: the list is the new Feed only when its stamp is newer than the press (on the server's clock)", async () => {
    const built = feed(DROPPED, [art("o1"), art("n1")], { stamp: { builtAt: 400, now: 3000 } })
    await built.run()
    expect(built.calls).toEqual(["swap o1,n1", "refresh"]) // re-picked o1 beside a new one: still the new Feed
    const old = feed(DROPPED, [art("o1"), art("o2"), art("n1")], { stamp: { builtAt: -60_000, now: 3000 } })
    await old.run()
    expect(old.calls).toEqual([`wait r1,o1,o2,o3,n1 ${5 + FEED_SIZE}`, "refresh"]) // the old list, a new row beside it: keep looking
  })

  it("a lost request the poller found nothing for: one more read swaps in a list that differs from the screen, else says so", async () => {
    // The stamp called a real new Feed old (rows put back by a settle keep their created_at): the re-read finds it.
    const found = feed(DROPPED, [art("o1"), art("o2"), art("o3")], { stamp: { builtAt: -60_000, now: 3000 } })
    await found.run()
    found.d.fetchList.mockResolvedValueOnce({ list: [art("o2"), art("n1")] })
    await found.idle()
    expect(found.calls).toEqual([`wait r1,o1,o2,o3 ${4 + FEED_SIZE}`, "refresh", "swap o2,n1"])
    // Still the cards on screen (the rated one aside): not silence.
    const same = feed(DROPPED, [art("o1"), art("o2"), art("o3")], { stamp: { builtAt: -60_000, now: 3000 } })
    await same.run()
    await same.idle()
    expect(same.calls.slice(2)).toEqual(["toast Couldn't find your new Feed. Reload the page to look again."])
    // Unreadable: the same.
    const offline = feed(DROPPED, null)
    await offline.run()
    await offline.idle()
    expect(offline.calls.slice(1)).toEqual(["toast Couldn't find your new Feed. Reload the page to look again."])
    // An answered request has nothing to look for again.
    const answered = feed({ ...result("in-flight", 200), body: { count: 0, pending: true }, replaced: false }, [art("o1")])
    await answered.run()
    expect(answered.idler()).toBeUndefined()
  })

  it("a lost request whose list has no stamp: nothing new means the old queue; something new is the new Feed", async () => {
    const same = feed(DROPPED, [art("o1"), art("o2")], { stamp: { builtAt: null, now: 3000 } })
    await same.run()
    expect(same.calls).toEqual([`wait r1,o1,o2,o3 ${4 + FEED_SIZE}`, "refresh"])
    const fresh = feed(DROPPED, [art("n1"), art("o1")], { stamp: { builtAt: null, now: 3000 } })
    await fresh.run()
    expect(fresh.calls).toEqual(["swap n1,o1", "refresh"])
  })
})
