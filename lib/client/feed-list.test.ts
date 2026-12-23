import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { createFeedList, isPlayable, type FeedRec } from "./feed-list"
import type { GenerateResult } from "./feed-generation"

const POLL = 2500
const PLAYS = [{ previewUrl: "https://audio.example.com/t.m4a" }]
const card = (id: string): FeedRec => ({ id, topTracks: PLAYS })
const result = (kind: GenerateResult["kind"], status: number, ok = status >= 200 && status < 300): GenerateResult => ({ kind, status, ok, body: {} })
const READY = result("ready", 200)
const DROPPED = result("error", 0)
const IN_FLIGHT = (replaced: boolean): GenerateResult => ({ ...result("in-flight", 200), body: { count: 0, pending: true }, replaced })
const NOT_FOUND = "toast Couldn't find your new Feed. Reload the page to look again."

/**
 * What GET /api/recommendations answers, one per read (the last repeats): ids (or cards); with a stamp, builtAt
 * and the server's now as ms from the press on the server's clock (1 h ahead of this one); "throw": offline; a
 * number: that non-ok status.
 */
type Answer = Array<string | FeedRec> | { ids: string[]; builtAt: number | null; now: number } | "throw" | number

/** A Feed showing `start`, `rated` among them; the server answers `answers` in turn. */
function feed(start: string[], rated: string[], answers: Answer[], o: { filling?: boolean } = {}) {
  const PRESS = 1_000_000_000_000
  const SKEW = 3_600_000
  let clock = PRESS
  const iso = (offset: number) => new Date(PRESS + SKEW + offset).toISOString()
  const queue = [...answers]
  const calls: string[] = []
  let onRead = () => {}
  const fetchImpl = vi.fn(async () => {
    onRead()
    const a = queue.length > 1 ? queue.shift()! : queue[0]
    if (a === "throw") throw new TypeError("Load failed")
    if (typeof a === "number") return new Response("{}", { status: a })
    const headers: Record<string, string> = {}
    let list = a as Array<string | FeedRec>
    if (!Array.isArray(a)) {
      clock = PRESS + a.now
      headers["X-Server-Now"] = iso(a.now)
      if (a.builtAt !== null) headers["X-Feed-Built-At"] = iso(a.builtAt)
      list = a.ids
    }
    const recommendations = list.map((x) => (typeof x === "string" ? card(x) : x))
    return new Response(JSON.stringify({ recommendations }), { headers })
  })
  let shown = start.map(card)
  const list = createFeedList<FeedRec>({
    initial: shown,
    filling: o.filling ?? false,
    onChange: (next) => { shown = next },
    rated: () => new Set(rated),
    fetchImpl: fetchImpl as unknown as typeof fetch,
    clock: () => clock,
  })
  list.start()
  const ports = {
    requestMore: vi.fn(async () => null as GenerateResult | null),
    toast: (m: string) => void calls.push(`toast ${m}`),
    signIn: () => void calls.push("signIn"),
    refresh: () => void calls.push("refresh"),
    sendPlaylist: (ids?: string[]) => void calls.push(`playlist ${ids ?? "server"}`),
    swapped: (f: FeedRec[]) => void calls.push(`swapped ${f.map((a) => a.id)}`),
  }
  const run = (r: GenerateResult | null, choice: "only" | "both" = "only") => {
    ports.requestMore.mockResolvedValueOnce(r)
    return list.regenerate(choice, ports)
  }
  return {
    list, calls, fetchImpl, run, ports,
    shown: () => shown.map((a) => a.id).join(","),
    /** Let the poller run this many ticks. */
    ticks: (n: number) => vi.advanceTimersByTimeAsync(POLL * n),
    onRead: (fn: () => void) => { onRead = fn },
  }
}
/** The Feed with one rated card (r1) and 3 unrated old ones on screen, a whole list (no poller at mount). */
const regenFeed = (answers: Answer[]) => feed(["r1", "o1", "o2", "o3"], ["r1"], answers)

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

describe("isPlayable", () => {
  it("needs a track with a non-empty preview URL", () => {
    expect(isPlayable(card("a"))).toBe(true)
    expect(isPlayable({ id: "a", topTracks: [{ previewUrl: null }, PLAYS[0]] })).toBe(true)
    for (const topTracks of [undefined, [], [{ previewUrl: null }], [{ previewUrl: "" }]]) expect(isPlayable({ id: "a", topTracks })).toBe(false)
  })
})

describe("Regenerate", () => {
  it("a finished run with a new list swaps it in, refreshes, and 'both' sends the playlist with the rated cards", async () => {
    const f = regenFeed([["n1", "n2"]])
    await f.run(READY, "both")
    expect(f.calls).toEqual(["swapped n1,n2", "refresh", "playlist n1,n2,r1"])
    expect(f.shown()).toBe("n1,n2")
  })

  it("a finished run whose list is empty waits for it, keeping every card; the old unrated cards count as new when they come back", async () => {
    const f = regenFeed([[], ["o1", "n1"]])
    await f.run(READY)
    expect(f.calls).toEqual(["refresh"])
    expect(f.shown()).toBe("r1,o1,o2,o3")
    await f.ticks(1)
    expect(f.shown()).toBe("r1,o1,n1") // the rated card stays; re-picked o1 is part of the new batch
  })

  it("nothing new: the cards stay, the toast says so, and 'both' says the playlist wasn't updated either", async () => {
    const f = regenFeed([["n1"]])
    await f.run(result("empty", 200))
    expect(f.calls).toEqual(["toast No new artists found. Try adding genres or artists in Settings."])
    await f.run(result("empty", 200), "both")
    expect(f.calls[1]).toBe("toast No new artists found. Try adding genres or artists in Settings. Your playlist wasn't updated.")
    expect(f.fetchImpl).not.toHaveBeenCalled()
  })

  it("nothing new because the server kept the queue over failed lookups (X-Feed-Kept): the cards stay, and the toast says why", async () => {
    const f = regenFeed([["n1"]])
    await f.run({ ...result("empty", 200), kept: true })
    expect(f.calls).toEqual(["toast Couldn't reach the music source for new artists. Your Feed is unchanged."])
    expect(f.shown()).toBe("r1,o1,o2,o3")
    expect(f.fetchImpl).not.toHaveBeenCalled()
  })

  it("a kept queue that still reports pending (X-Feed-Kept, in-flight): the kept toast at once, no wait, and 'both' sends no playlist", async () => {
    const f = regenFeed([["o1", "o2", "o3"], ["n1"]])
    await f.run({ ...IN_FLIGHT(false), kept: true }, "both")
    expect(f.calls).toEqual(["toast Couldn't reach the music source for new artists. Your Feed is unchanged. Your playlist wasn't updated."])
    expect(f.shown()).toBe("r1,o1,o2,o3")
    expect(f.fetchImpl).not.toHaveBeenCalled()
  })

  it("nothing new written but re-picked rows set the old queue aside (empty + X-Feed-Replaced): the list read is the new Feed", async () => {
    const f = regenFeed([["o1", "o2"]])
    await f.run({ ...result("empty", 200), body: { count: 0 }, replaced: true }, "both")
    expect(f.calls).toEqual(["swapped o1,o2", "refresh", "playlist o1,o2,r1"])
  })

  it("a late Regenerate that appended instead (count > 0, X-Feed-Replaced: false): a list with new artists is swapped in", async () => {
    const f = regenFeed([["o1", "o2", "o3", "n1"]])
    await f.run({ ...READY, body: { count: 1 }, replaced: false }, "both")
    expect(f.calls).toEqual(["swapped o1,o2,o3,n1", "refresh", "playlist o1,o2,o3,n1,r1"])
  })

  it("a late Regenerate whose new artists wait behind the full list: the cards stay and the toast says so; 'both' sends nothing", async () => {
    const f = regenFeed([["o1", "o2", "o3"]])
    await f.run({ ...READY, body: { count: 5 }, replaced: false }, "both")
    expect(f.calls).toEqual(["toast Making a new Feed took too long, so yours is unchanged. Try again. Your playlist wasn't updated."])
    expect(f.shown()).toBe("r1,o1,o2,o3")
  })

  it("a lost request whose list is still the old, full queue is provisional: no swap, and the poller waits for ids it has not seen", async () => {
    const f = regenFeed([["o1", "o2", "o3"], ["o1", "o2", "o3"], ["o2", "n1"], ["o2", "n1", "n2"]])
    await f.run(DROPPED, "both")
    expect(f.calls).toEqual(["refresh"]) // "both": the toast says the playlist wasn't updated
    await f.ticks(1)
    expect(f.shown()).toBe("r1,o1,o2,o3") // nothing it hasn't seen: never stops at once, keeps looking
    await f.ticks(1)
    expect(f.shown()).toBe("r1,n1") // the first new cards take the unrated cards' place
    await f.ticks(1)
    expect(f.shown()).toBe("r1,n1,n2") // later ones go at the end
  })

  it("a finished run's list is the answer even when it only holds ids already on screen", async () => {
    const f = regenFeed([["o1", "o2"]])
    await f.run(READY)
    expect(f.calls).toEqual(["swapped o1,o2", "refresh"])
  })

  it("a lost request whose list holds new artists swaps it in", async () => {
    const f = regenFeed([["n1", "o1"]])
    await f.run(DROPPED)
    expect(f.calls).toEqual(["swapped n1,o1", "refresh"])
  })

  it("a lost request with an unreadable list keeps the cards, waits, and does not refresh (offline that reloads to a blank page)", async () => {
    const f = regenFeed(["throw", ["o1", "o2", "o3"], ["n1"]])
    await f.run(DROPPED)
    expect(f.calls).toEqual([])
    await f.ticks(2)
    expect(f.shown()).toBe("r1,n1") // the cards on screen count as seen
  })

  it("a failed run (429, 500) does nothing more; 401 signs in; a left Feed does nothing, but 'both' still updates the playlist", async () => {
    for (const r of [result("cooldown", 429, false), result("error", 500, false)]) {
      const f = regenFeed([["n1"]])
      await f.run(r)
      expect(f.calls).toEqual([])
      expect(f.fetchImpl).not.toHaveBeenCalled()
    }
    const u = regenFeed([[]])
    await u.run(result("unauthorized", 401, false))
    expect(u.calls).toEqual(["signIn"])
    const gone = regenFeed([["n1"]])
    gone.list.stop()
    await gone.run(READY, "both")
    expect(gone.calls).toEqual(["playlist server"])
    const none = regenFeed([[]])
    await none.run(null)
    expect(none.calls).toEqual([])
  })

  it("the Feed left while the list is read: nothing is swapped, but 'both' still sends the playlist", async () => {
    for (const choice of ["only", "both"] as const) {
      const f = regenFeed([["n1"]])
      f.onRead(() => f.list.stop())
      await f.run(READY, choice)
      expect(f.calls).toEqual(choice === "both" ? ["playlist server"] : [])
      expect(f.shown()).toBe("r1,o1,o2,o3")
    }
  })

  it("an in-flight answer (count 0) whose build set nothing aside keeps the old queue: provisional, and \"both\" sends the server's Feed", async () => {
    const f = regenFeed([["o1", "o2", "o3"], ["o1", "n1"]])
    await f.run(IN_FLIGHT(false), "both")
    expect(f.calls).toEqual(["refresh", "playlist server"])
    await f.ticks(1)
    expect(f.shown()).toBe("r1,n1") // the old ids count as seen
  })

  it("an in-flight answer (count 0) whose build set the old queue aside is the new Feed, though it re-picked cards on screen", async () => {
    const f = regenFeed([["o1", "o2"]])
    await f.run(IN_FLIGHT(true), "both")
    expect(f.calls).toEqual(["swapped o1,o2", "refresh", "playlist o1,o2,r1"])
  })

  it("a lost request: the list is the new Feed only when its stamp is newer than the press (on the server's clock)", async () => {
    const built = regenFeed([{ ids: ["o1", "n1"], builtAt: 400, now: 3000 }])
    await built.run(DROPPED)
    expect(built.calls).toEqual(["swapped o1,n1", "refresh"]) // re-picked o1 beside a new one: still the new Feed
    const old = regenFeed([{ ids: ["o1", "o2", "n1"], builtAt: -60_000, now: 3000 }, ["n1", "n2"]])
    await old.run(DROPPED)
    expect(old.calls).toEqual(["refresh"]) // the old list, a new row beside it: keep looking
    await old.ticks(1)
    expect(old.shown()).toBe("r1,n2") // n1 came with the old list: seen
  })

  it("a lost request whose list has no stamp: nothing new means the old queue; something new is the new Feed", async () => {
    const same = regenFeed([{ ids: ["o1", "o2"], builtAt: null, now: 3000 }])
    await same.run(DROPPED)
    expect(same.calls).toEqual(["refresh"])
    const fresh = regenFeed([{ ids: ["n1", "o1"], builtAt: null, now: 3000 }])
    await fresh.run(DROPPED)
    expect(fresh.calls).toEqual(["swapped n1,o1", "refresh"])
  })

  it("a lost request the poller found nothing for: one more read swaps in a list that differs from the screen, else says so", async () => {
    // The stamp called a real new Feed old (rows put back by a settle keep their created_at): the re-read finds it.
    const found = regenFeed([{ ids: ["o1", "o2", "o3"], builtAt: -60_000, now: 3000 }, ["o2"]])
    await found.run(DROPPED)
    await found.ticks(8) // 8 idle polls
    expect(found.calls).toEqual(["refresh", "swapped o2"])
    expect(found.fetchImpl).toHaveBeenCalledTimes(10)
    // Still the cards on screen (the rated one aside): not silence.
    const same = regenFeed([{ ids: ["o1", "o2", "o3"], builtAt: -60_000, now: 3000 }, ["o1", "o2", "o3"]])
    await same.run(DROPPED)
    await same.ticks(8)
    expect(same.calls).toEqual(["refresh", NOT_FOUND])
    // Unreadable: polls that throw don't count as idle, so after the 60 s ceiling (and the final poll's retry).
    const offline = regenFeed(["throw"])
    await offline.run(DROPPED)
    await offline.ticks(24)
    expect(offline.calls).toEqual([])
    await offline.ticks(2)
    expect(offline.calls).toEqual([NOT_FOUND])
    // An answered request has nothing to look for again; a wait the poller found cards for, neither.
    const answered = regenFeed([["o1"]])
    await answered.run(IN_FLIGHT(false))
    await answered.ticks(10)
    expect(answered.fetchImpl).toHaveBeenCalledTimes(9)
    expect(answered.calls).toEqual(["refresh"])
    const some = regenFeed([["o1", "o2", "o3"], ["n1"], ["n1"]])
    await some.run(DROPPED)
    await some.ticks(12)
    expect(some.calls).toEqual(["refresh"])
    expect(some.shown()).toBe("r1,n1")
  })

  it("a look-again still reading when a newer Regenerate swaps is dropped: the newer list stays", async () => {
    const answer = (ids: string[]) => new Response(JSON.stringify({ recommendations: ids.map(card) }))
    const f = regenFeed([["o1", "o2", "o3"]])
    await f.run(DROPPED)
    await f.ticks(7)
    let release!: () => void
    f.fetchImpl
      .mockImplementationOnce(async () => answer(["o1", "o2", "o3"])) // the 8th idle poll
      .mockImplementationOnce(() => new Promise<Response>((r) => { release = () => r(answer(["x1"])) })) // look again
    await f.ticks(1)
    expect(f.fetchImpl).toHaveBeenCalledTimes(10)
    f.fetchImpl.mockImplementationOnce(async () => answer(["n1", "n2"]))
    await f.list.regenerate("only", { ...f.ports, requestMore: async () => READY })
    expect(f.shown()).toBe("n1,n2")
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(f.shown()).toBe("n1,n2")
    expect(f.calls).toEqual(["refresh", "swapped n1,n2", "refresh"])
  })

  it("a lost request's wait superseded by a top-up: its look-again never runs", async () => {
    const f = regenFeed([["o1", "o2", "o3"]])
    await f.run(DROPPED)
    f.list.fill()
    await f.ticks(10)
    expect(f.calls).toEqual(["refresh"])
  })

  it("a wait that went idle, then a Regenerate that swaps: the poller's later cards are appended, not a replacement", async () => {
    const f = feed(["r1", "o1", "o2"], ["r1"], ["throw", ["n1", "n2"], ["n1", "n2", "n3"]])
    await f.run(DROPPED)
    await f.list.regenerate("only", { ...f.ports, requestMore: async () => READY })
    expect(f.shown()).toBe("n1,n2")
    await f.ticks(1) // the rest of that batch
    expect(f.shown()).toBe("n1,n2,n3")
  })

  it("a wait whose poller stopped with nothing new ends with it: a later top-up's cards go at the end, not in the old cards' place", async () => {
    const f = regenFeed([...Array(9).fill([]), ["n1"]])
    await f.run(READY)
    await f.ticks(8) // the read, then 8 idle polls: the poller stops
    f.list.fill()
    await f.ticks(1)
    expect(f.shown()).toBe("r1,o1,o2,o3,n1")
  })

  it("after a swap the poller counts only the fresh list: an old card the new batch brings back is appended", async () => {
    const f = regenFeed([["n1"], ["n1", "o1"]])
    await f.run(READY)
    await f.ticks(1)
    expect(f.shown()).toBe("n1,o1")
  })
})

describe("the poller", () => {
  it("brings the rest of a filling list to the end, playable cards only, each once however many polls bring it back", async () => {
    const mute: FeedRec = { id: "m1", topTracks: [{ previewUrl: null }] }
    const f = feed(["r1", "o1"], ["r1"], [["o1", "a"], ["a", "b", mute], ["a", "b", "c"], ["d"]], { filling: true })
    await f.ticks(16)
    expect(f.shown()).toBe("r1,o1,a,b,c,d")
    expect(f.fetchImpl).toHaveBeenCalledTimes(12) // stops 8 idle polls after the last new card
  })

  it("stops once the Feed is full: another poll could start the next list", async () => {
    const f = feed(["a1", "a2", "a3"], [], [Array.from({ length: 17 }, (_, i) => `b${i}`)], { filling: true })
    await f.ticks(6)
    expect(f.shown().split(",")).toHaveLength(20)
    expect(f.fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("a whole list doesn't poll; a top-up starts it, up to a whole Feed, and again after an idle stop", async () => {
    const whole = ["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8"]
    const f = feed(whole, [], [[], ["a"]])
    await f.ticks(3)
    expect(f.fetchImpl).not.toHaveBeenCalled()
    f.list.fill()
    await f.ticks(10)
    expect(f.fetchImpl).toHaveBeenCalledTimes(10) // empty, then "a", then 8 idle polls
    expect(f.shown()).toBe(`${whole},a`)
    f.list.fill()
    await f.ticks(9)
    expect(f.fetchImpl).toHaveBeenCalledTimes(18) // "a" is seen: 8 idle polls
  })

  it("#175: resuming past the 60s ceiling polls once more, then stops", async () => {
    const f = feed([], [], [["a"], ["b"]], { filling: true })
    vi.setSystemTime(Date.now() + 70_000) // tab frozen: clock moved, no ticks ran
    await f.ticks(1)
    expect(f.shown()).toBe("a")
    await f.ticks(3)
    expect(f.fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("#175 Y3-e: a thrown final GET is retried once before stopping", async () => {
    const f = feed([], [], ["throw", ["a"]], { filling: true })
    vi.setSystemTime(Date.now() + 70_000)
    await f.ticks(1)
    await vi.advanceTimersByTimeAsync(1_500)
    expect(f.fetchImpl).toHaveBeenCalledTimes(2)
    expect(f.shown()).toBe("a")
    await f.ticks(3)
    expect(f.fetchImpl).toHaveBeenCalledTimes(2)
  })

  it("non-ok answers count as idle polls: three 401s stop the poller", async () => {
    const f = feed([], [], [401], { filling: true })
    await f.ticks(6)
    expect(f.fetchImpl).toHaveBeenCalledTimes(3)
  })

  it("a remount (StrictMode: start, stop, start) drops the first run's poll in flight, and polling goes on", async () => {
    const f = feed(["a1"], [], [["b"]], { filling: true })
    let release!: () => void
    f.fetchImpl.mockImplementationOnce(() => new Promise<Response>((r) => { release = () => r(new Response(JSON.stringify({ recommendations: [card("x")] }))) }))
    await f.ticks(1)
    f.list.stop()
    f.list.start()
    release()
    await f.ticks(1)
    expect(f.shown()).toBe("a1,b")
  })

  it("a card rated during a wait stays when the new batch takes the unrated cards' place", async () => {
    const rated = ["r1"]
    const f = feed(["r1", "o1", "o2"], rated, [[], ["n1"]])
    await f.run(READY)
    rated.push("o1")
    await f.ticks(1)
    expect(f.shown()).toBe("r1,o1,n1")
  })

  it("a poll still in flight when the Feed unmounts never appends", async () => {
    const f = feed([], [], [["a"]], { filling: true })
    let release!: () => void
    f.fetchImpl.mockImplementationOnce(() => new Promise<Response>((r) => { release = () => r(new Response(JSON.stringify({ recommendations: [card("a")] }))) }))
    await f.ticks(1)
    f.list.stop()
    release()
    await f.ticks(2)
    expect(f.shown()).toBe("")
  })
})
