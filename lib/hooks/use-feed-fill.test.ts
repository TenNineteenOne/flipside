import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { isPlayable, selectNewPlayable, createFeedFillController, type FeedRec } from "./use-feed-fill"

const POLL_INTERVAL_MS = 2500

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function rec(id: string, previewUrl: string | null | undefined): FeedRec {
  const topTracks =
    previewUrl === undefined
      ? undefined
      : [{ previewUrl }]
  return {
    id,
    topTracks,
  }
}

function playableRec(id: string): FeedRec {
  return rec(id, "https://audio.example.com/track.m4a")
}

function unplayableRec(id: string): FeedRec {
  return rec(id, null)
}

function noTracksRec(id: string): FeedRec {
  return { id }
}

// ---------------------------------------------------------------------------
// isPlayable
// ---------------------------------------------------------------------------

describe("isPlayable", () => {
  it("is true when at least one track has a non-empty previewUrl", () => {
    expect(isPlayable(playableRec("a"))).toBe(true)
  })

  it("is false when all tracks have null previewUrl", () => {
    expect(isPlayable(unplayableRec("a"))).toBe(false)
  })

  it("is false when all tracks have empty-string previewUrl", () => {
    const r = rec("a", "")
    expect(isPlayable(r)).toBe(false)
  })

  it("is false when topTracks is undefined", () => {
    expect(isPlayable(noTracksRec("a"))).toBe(false)
  })

  it("is false when topTracks is an empty array", () => {
    const r: FeedRec = { id: "a", topTracks: [] }
    expect(isPlayable(r)).toBe(false)
  })

  it("is true when mixed tracks include at least one playable", () => {
    const r: FeedRec = {
      id: "a",
      topTracks: [{ previewUrl: null }, { previewUrl: "https://audio.example.com/t.m4a" }],
    }
    expect(isPlayable(r)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// selectNewPlayable
// ---------------------------------------------------------------------------

describe("selectNewPlayable", () => {
  it("returns playable recs not in seenIds", () => {
    const seen = new Set(["a"])
    const fetched = [playableRec("a"), playableRec("b"), playableRec("c")]
    const result = selectNewPlayable(seen, fetched)
    expect(result.map((r) => r.id)).toEqual(["b", "c"])
  })

  it("excludes unplayable recs even if not in seenIds", () => {
    const seen = new Set<string>()
    const fetched = [playableRec("a"), unplayableRec("b"), noTracksRec("c")]
    const result = selectNewPlayable(seen, fetched)
    expect(result.map((r) => r.id)).toEqual(["a"])
  })

  it("excludes recs already in seenIds regardless of playability", () => {
    const seen = new Set(["a", "b"])
    const fetched = [playableRec("a"), playableRec("b"), playableRec("c")]
    const result = selectNewPlayable(seen, fetched)
    expect(result.map((r) => r.id)).toEqual(["c"])
  })

  it("returns empty array when all are seen", () => {
    const seen = new Set(["a", "b"])
    const fetched = [playableRec("a"), playableRec("b")]
    expect(selectNewPlayable(seen, fetched)).toHaveLength(0)
  })

  it("returns empty array when all are unplayable", () => {
    const seen = new Set<string>()
    const fetched = [unplayableRec("a"), unplayableRec("b")]
    expect(selectNewPlayable(seen, fetched)).toHaveLength(0)
  })

  it("returns empty array for empty fetched input", () => {
    const seen = new Set(["a"])
    expect(selectNewPlayable(seen, [])).toHaveLength(0)
  })

  it("preserves order of fetched recs", () => {
    const seen = new Set<string>()
    const fetched = [playableRec("c"), playableRec("a"), playableRec("b")]
    const result = selectNewPlayable(seen, fetched)
    expect(result.map((r) => r.id)).toEqual(["c", "a", "b"])
  })

  it("handles idle scenario: all fetched recs already seen", () => {
    const seen = new Set(["x", "y", "z"])
    const fetched = [playableRec("x"), playableRec("y"), playableRec("z")]
    // Simulates a poll where server returned same 3 recs — idle, nothing new.
    expect(selectNewPlayable(seen, fetched)).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// createFeedFillController — restart()
// ---------------------------------------------------------------------------

// Queue-based fetch mock: each call to fetchImpl pops the next queued batch of
// recs (or an empty batch once the queue is drained, simulating an idle poll).
function makeQueuedFetch(batches: FeedRec[][]) {
  const queue = [...batches]
  const fetchImpl = vi.fn(async () => {
    const recommendations = queue.length > 0 ? queue.shift()! : []
    return {
      ok: true,
      json: async () => ({ recommendations }),
    } as unknown as Response
  })
  return fetchImpl
}

describe("createFeedFillController", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("restart after idle-stop resumes appending", async () => {
    // targetCount=10, initialIds empty → auto-starts. First 8 polls return
    // nothing new, tripping the idle-stop (MAX_IDLE_POLLS=8).
    const fetchImpl = makeQueuedFetch([])
    const onAppend = vi.fn()
    const controller = createFeedFillController<FeedRec>({
      initialIds: [],
      targetCount: 10,
      onAppend,
      fetchImpl,
    })

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 8)
    expect(onAppend).not.toHaveBeenCalled()
    expect(fetchImpl).toHaveBeenCalledTimes(8) // idle-stopped

    // Confirms the idle-stop actually cleared the interval: no further polls
    // until restart() is called.
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2)
    expect(fetchImpl).toHaveBeenCalledTimes(8)

    fetchImpl.mockImplementationOnce(async () => ({
      ok: true,
      json: async () => ({ recommendations: [playableRec("a")] }),
    }) as unknown as Promise<Response>)

    controller.restart()
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)

    expect(onAppend).toHaveBeenCalledTimes(1)
    expect(onAppend.mock.calls[0][0].map((r: FeedRec) => r.id)).toEqual(["a"])
  })

  it("restart's onIdle runs when that run stops with nothing new, not when it found cards or was restarted", async () => {
    const idle = vi.fn()
    const empty = createFeedFillController<FeedRec>({ initialIds: ["a"], targetCount: 1, onAppend: vi.fn(), fetchImpl: makeQueuedFetch([]) })
    empty.restart(["a"], 5, idle)
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 8)
    expect(idle).toHaveBeenCalledTimes(1)

    const found = vi.fn()
    const some = createFeedFillController<FeedRec>({ initialIds: ["a"], targetCount: 1, onAppend: vi.fn(), fetchImpl: makeQueuedFetch([[playableRec("b")]]) })
    some.restart(["a"], 5, found)
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 10)
    expect(found).not.toHaveBeenCalled()

    const replaced = vi.fn()
    const again = createFeedFillController<FeedRec>({ initialIds: ["a"], targetCount: 1, onAppend: vi.fn(), fetchImpl: makeQueuedFetch([]) })
    again.restart(["a"], 5, replaced)
    again.restart(["a"], 5)
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 10)
    expect(replaced).not.toHaveBeenCalled()
  })

  it("restart with the ids on screen appends a card that was in the replaced list", async () => {
    const onAppend = vi.fn()
    const controller = createFeedFillController<FeedRec>({
      initialIds: ["old", "kept"], targetCount: 2, onAppend, fetchImpl: makeQueuedFetch([[playableRec("old"), playableRec("new")]]),
    })
    controller.restart(["new"])
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(onAppend.mock.calls[0][0].map((r: FeedRec) => r.id)).toEqual(["old"])
  })

  it("restart begins polling when the controller never auto-started", async () => {
    // initialIds.length (2) >= targetCount (2) → never auto-starts.
    const fetchImpl = makeQueuedFetch([[playableRec("c")]])
    const onAppend = vi.fn()
    const controller = createFeedFillController<FeedRec>({
      initialIds: ["a", "b"],
      targetCount: 2,
      onAppend,
      fetchImpl,
    })

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2)
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(onAppend).not.toHaveBeenCalled()

    controller.restart()
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(onAppend).toHaveBeenCalledTimes(1)
    expect(onAppend.mock.calls[0][0].map((r: FeedRec) => r.id)).toEqual(["c"])
  })

  it("restart extends the target past the original targetCount", async () => {
    // targetCount=2: reaches target after two 1-rec appends and stops.
    const fetchImpl = makeQueuedFetch([[playableRec("a")], [playableRec("b")]])
    const onAppend = vi.fn()
    const controller = createFeedFillController<FeedRec>({
      initialIds: [],
      targetCount: 2,
      onAppend,
      fetchImpl,
    })

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2)
    expect(onAppend).toHaveBeenCalledTimes(2) // shownCount now 2, target reached — stopped

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2)
    expect(fetchImpl).toHaveBeenCalledTimes(2) // confirms it stayed stopped at the old target

    // Restart sets the target to a whole Feed (20), so polling past the
    // original targetCount=2 must continue appending instead of stopping.
    fetchImpl.mockImplementationOnce(async () => ({
      ok: true,
      json: async () => ({ recommendations: [playableRec("c")] }),
    }) as unknown as Promise<Response>)

    controller.restart()
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)

    expect(onAppend).toHaveBeenCalledTimes(3)
    expect(onAppend.mock.calls[2][0].map((r: FeedRec) => r.id)).toEqual(["c"])
  })

  it("a restart stops once the Feed is full: another poll could start the next list", async () => {
    const batch = (from: number, n: number) => Array.from({ length: n }, (_, i) => playableRec(`r${from + i}`))
    const fetchImpl = makeQueuedFetch([batch(4, 17)])
    const onAppend = vi.fn()
    const controller = createFeedFillController<FeedRec>({ initialIds: [], targetCount: 0, onAppend, fetchImpl })
    controller.restart(["r1", "r2", "r3"])
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 6)
    expect(onAppend).toHaveBeenCalledTimes(1)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("#175: resuming past the 60s ceiling polls once more, then stops", async () => {
    const fetchImpl = makeQueuedFetch([[playableRec("a")], [playableRec("b")]])
    const onAppend = vi.fn()
    createFeedFillController<FeedRec>({ initialIds: [], targetCount: 10, onAppend, fetchImpl })

    vi.setSystemTime(Date.now() + 70_000) // tab frozen: clock moved, no ticks ran
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(onAppend.mock.calls[0][0].map((r: FeedRec) => r.id)).toEqual(["a"])

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3)
    expect(fetchImpl).toHaveBeenCalledTimes(1) // stopped after the final check
  })

  it("#175 Y3-e: a thrown final GET is retried once before stopping", async () => {
    const ok = { ok: true, json: async () => ({ recommendations: [playableRec("a")] }) } as unknown as Response
    const fetchImpl = vi.fn().mockRejectedValueOnce(new TypeError("Load failed")).mockResolvedValue(ok)
    const onAppend = vi.fn()
    createFeedFillController<FeedRec>({ initialIds: [], targetCount: 10, onAppend, fetchImpl })

    vi.setSystemTime(Date.now() + 70_000)
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    await vi.advanceTimersByTimeAsync(1_500)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(onAppend.mock.calls[0][0].map((r: FeedRec) => r.id)).toEqual(["a"])
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3)
    expect(fetchImpl).toHaveBeenCalledTimes(2) // stopped
  })

  it("non-ok answers count as idle polls: three 401s stop the poller", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 401 }) as unknown as Response)
    createFeedFillController<FeedRec>({ initialIds: [], targetCount: 10, onAppend: vi.fn(), fetchImpl })
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 6)
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it("a poll still in flight when stop() runs never appends", async () => {
    let resolve!: (r: Response) => void
    const fetchImpl = vi.fn(() => new Promise<Response>((r) => { resolve = r }))
    const onAppend = vi.fn()
    const controller = createFeedFillController<FeedRec>({ initialIds: [], targetCount: 10, onAppend, fetchImpl })
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    controller.stop() // e.g. unmount
    resolve({ ok: true, json: async () => ({ recommendations: [playableRec("a")] }) } as unknown as Response)
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2)
    expect(onAppend).not.toHaveBeenCalled()
  })
  it("appends an artist once, however many polls bring it back, and counts it once", async () => {
    const fetchImpl = makeQueuedFetch([[playableRec("a")], [playableRec("a"), playableRec("b")], [playableRec("a"), playableRec("b"), playableRec("c")], [playableRec("d")]])
    const onAppend = vi.fn()
    createFeedFillController<FeedRec>({ initialIds: [], targetCount: 4, onAppend, fetchImpl })
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 6)
    expect(onAppend.mock.calls.map(([recs]) => recs.map((r: FeedRec) => r.id))).toEqual([["a"], ["b"], ["c"], ["d"]])
    expect(fetchImpl).toHaveBeenCalledTimes(4) // full: no poll after the fourth
  })
})
