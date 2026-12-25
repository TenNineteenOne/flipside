import { describe, it, expect, vi, beforeEach } from "vitest"
import { createSettingsWriter } from "./settings-writer"
import {
  classifyGenerate,
  createFeedGeneration,
  SAVED_WAIT_MS,
  loaderAction,
  pollRecsUntilReady,
  postGenerate,
  generateAhead,
  loadFirstFeed,
  readGenerateResponse,
  type ToastLike,
} from "./feed-generation"

function res(status: number, body: unknown = {}): Response {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) } as Response
}

function makeToast() {
  return Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) as unknown as ToastLike & {
    error: ReturnType<typeof vi.fn>
    success: ReturnType<typeof vi.fn>
  }
}

const COOLDOWN = { error: "Please wait before generating more recommendations" }
const QUEUE = { error: "Your discovery queue is full. Please review some artists before generating more." }

describe("classifyGenerate", () => {
  it.each([
    [200, { count: 20 }, "ready"],
    [200, {}, "ready"],
    [200, { count: 5, pending: true }, "ready"],
    [200, { count: 0, pending: true }, "in-flight"],
    [200, { count: 0 }, "empty"],
    [401, {}, "unauthorized"],
    [429, COOLDOWN, "cooldown"],
    [429, QUEUE, "queue-full"],
    [503, { error: "Music service temporarily unavailable" }, "unavailable"],
    [500, {}, "error"],
  ] as const)("%i %j → %s", (status, body, kind) => {
    expect(classifyGenerate(status, body)).toBe(kind)
  })

  it("postGenerate turns a network failure into status 0", async () => {
    const r = await postGenerate(vi.fn().mockRejectedValue(new TypeError("Failed to fetch")))
    expect(r).toMatchObject({ kind: "error", status: 0, ok: false, error: "Failed to fetch" })
  })
})

describe("readGenerateResponse", () => {
  it("reads X-Feed-Replaced into replaced; absent stays undefined", async () => {
    const withHeader = (v: string | null) => ({ ...res(200, { count: 0, pending: true }), headers: new Headers(v === null ? {} : { "X-Feed-Replaced": v }) }) as Response
    expect((await readGenerateResponse(withHeader("true"))).replaced).toBe(true)
    expect((await readGenerateResponse(withHeader("false"))).replaced).toBe(false)
    expect((await readGenerateResponse(withHeader(null))).replaced).toBeUndefined()
    expect((await readGenerateResponse(res(200))).replaced).toBeUndefined() // no headers at all
  })

  it("reads X-Feed-Kept into kept; absent stays undefined", async () => {
    const kept = { ...res(200, { count: 0 }), headers: new Headers({ "X-Feed-Kept": "true" }) } as Response
    expect(await readGenerateResponse(kept)).toMatchObject({ kind: "empty", kept: true })
    expect((await readGenerateResponse(res(200, { count: 0 }))).kept).toBeUndefined()
  })
})

describe("loaderAction (RecommendationsLoader)", () => {
  const run = async (status: number, body: object = {}) => loaderAction(await postGenerate(vi.fn().mockResolvedValue(res(status, body))))

  it("refreshes on ready and on a full queue", async () => {
    expect(await run(200, { count: 3 })).toEqual({ action: "refresh" })
    expect(await run(429, QUEUE)).toEqual({ action: "refresh" })
  })
  it("polls on cooldown and on count:0 + pending", async () => {
    expect(await run(429, COOLDOWN)).toEqual({ action: "poll" })
    expect(await run(200, { count: 0, pending: true })).toEqual({ action: "poll" })
  })
  it("errors with the server text, the no-artists copy, or the default", async () => {
    expect(await run(503, { error: "Music service temporarily unavailable" })).toEqual({ action: "error", message: "Music service temporarily unavailable" })
    expect((await run(200, { count: 0 })).action).toBe("error")
    expect(await run(401)).toEqual({ action: "error", message: "Generation failed" })
  })
  it("#175 F13: a thrown POST (iOS backgrounding) polls instead of surfacing the raw message", async () => {
    expect(loaderAction(await postGenerate(vi.fn().mockRejectedValue(new TypeError("Load failed"))))).toEqual({ action: "poll" })
  })
})

describe("#175 F13 pollRecsUntilReady", () => {
  const deps = (fetchImpl: ReturnType<typeof vi.fn>) => {
    let t = 0
    return { deadline: 10_000, intervalMs: 2500, isCancelled: () => false, fetchImpl: fetchImpl as unknown as typeof fetch, now: () => t, sleep: async (ms: number) => { t += ms } }
  }
  it("a thrown poll fetch is transient: keeps polling and reaches ready", async () => {
    const fetchImpl = vi.fn()
      .mockRejectedValueOnce(new TypeError("Load failed"))
      .mockResolvedValue(res(200, { recommendations: [{}] }))
    expect(await pollRecsUntilReady(deps(fetchImpl))).toBe("ready")
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })
  it("only times out once the deadline passes", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError("Load failed"))
    expect(await pollRecsUntilReady(deps(fetchImpl))).toBe("timeout")
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  })
})

describe("createFeedGeneration.requestMore", () => {
  it("waits for a settings save on its way before it asks for the build (#318)", async () => {
    let land!: () => void
    const landed = new Promise<void>((r) => { land = r })
    const writer = createSettingsWriter()
    void writer.set("selectedGenres", ["jazz"], () => landed)
    await new Promise((r) => setTimeout(r, 0)) // the save is sent a moment after set()
    const fetchImpl = vi.fn(async () => res(200, { count: 1 }))
    const run = createFeedGeneration({ fetchImpl, toast: makeToast() }).requestMore({ replace: true })
    await new Promise((r) => setTimeout(r, 10))
    expect(fetchImpl).not.toHaveBeenCalled()
    land()
    await run
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("waits for a genre save queued behind one in flight, not only the one sent (#318)", async () => {
    const lands: (() => void)[] = []
    const send = () => new Promise<void>((r) => lands.push(r))
    const writer = createSettingsWriter()
    void writer.set("selectedGenres", ["a"], send)
    void writer.set("selectedGenres", ["b"], send) // waits its turn behind "a"
    await new Promise((r) => setTimeout(r, 0))
    const fetchImpl = vi.fn(async () => res(200, { count: 1 }))
    const run = createFeedGeneration({ fetchImpl, toast: makeToast() }).requestMore({ replace: true })
    try {
      lands.shift()!() // "a" lands; "b" is sent now
      await new Promise((r) => setTimeout(r, 10))
      expect(fetchImpl).not.toHaveBeenCalled()
    } finally {
      lands.splice(0).forEach((land) => land()) // the saves are tracked page-wide: none left on its way
    }
    await run
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("waits only for saves a build reads, and at most SAVED_WAIT_MS (#318)", async () => {
    vi.useFakeTimers()
    let land!: () => void
    const hung = new Promise<void>((r) => { land = r })
    try {
      const writer = createSettingsWriter()
      void writer.set("weeklyPlaylist", true, () => hung) // never lands, and no build reads it
      await vi.advanceTimersByTimeAsync(0)
      const fetchImpl = vi.fn(async () => res(200, { count: 1 }))
      await createFeedGeneration({ fetchImpl, toast: makeToast() }).requestMore({})
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      void writer.set("fameLevel", 1, () => hung) // a build reads it, but it hangs
      await vi.advanceTimersByTimeAsync(0)
      const run = createFeedGeneration({ fetchImpl, toast: makeToast() }).requestMore({})
      await vi.advanceTimersByTimeAsync(SAVED_WAIT_MS - 1)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      await run
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    } finally {
      land() // the saves are tracked page-wide: the next tests start with none on its way
      vi.useRealTimers()
      await hung
    }
  })

  it("guards re-entry synchronously and flips generating", async () => {
    let resolve: (r: Response) => void = () => {}
    const fetchImpl = vi.fn(() => new Promise<Response>((r) => { resolve = r }))
    const changes: boolean[] = []
    const gen = createFeedGeneration({ fetchImpl, toast: makeToast(), onGeneratingChange: (g) => changes.push(g) })
    const first = gen.requestMore()
    expect(await gen.requestMore()).toBeNull()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    resolve(res(200, { count: 1 }))
    expect((await first)?.kind).toBe("ready")
    expect(changes).toEqual([true, false])
    expect(gen.generating).toBe(false)
  })

  it("Load more (not silent): no toast on a softened 200, raw server error on 429, nothing on 401", async () => {
    const toast = makeToast()
    const fetchImpl = vi.fn()
    const gen = createFeedGeneration({ fetchImpl, toast })

    fetchImpl.mockResolvedValueOnce(res(200, { count: 4 }))
    await gen.requestMore()
    expect(toast).not.toHaveBeenCalled()

    fetchImpl.mockResolvedValueOnce(res(429, COOLDOWN))
    await gen.requestMore()
    expect(toast.error).toHaveBeenLastCalledWith(COOLDOWN.error)

    fetchImpl.mockResolvedValueOnce(res(503, {}))
    await gen.requestMore()
    expect(toast.error).toHaveBeenLastCalledWith("Generation failed")

    toast.error.mockClear()
    fetchImpl.mockResolvedValueOnce(res(401))
    expect((await gen.requestMore())?.kind).toBe("unauthorized")
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("a network drop toasts plain words, never the browser's own ('Failed to fetch')", async () => {
    const toast = makeToast()
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"))
    const gen = createFeedGeneration({ fetchImpl, toast })
    expect((await gen.requestMore())?.status).toBe(0)
    expect(toast.error).toHaveBeenLastCalledWith("Lost the connection. Try again.")
    // Regenerate: the server usually finished, and the Feed goes looking for what it wrote.
    await gen.requestMore({ replace: true })
    expect(toast.error).toHaveBeenLastCalledWith("Lost the connection. Looking for your new Feed.")
    await gen.requestMore({ replace: true, lost: "Lost the connection. Your playlist wasn't updated." })
    expect(toast.error).toHaveBeenLastCalledWith("Lost the connection. Your playlist wasn't updated.")
  })

  it("top-up (silent): no toasts on 429 or softened", async () => {
    const toast = makeToast()
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(res(429, COOLDOWN))
      .mockResolvedValueOnce(res(200, { count: 2 }))
    const gen = createFeedGeneration({ fetchImpl, toast })
    expect((await gen.requestMore({ silent: true }))?.ok).toBe(false)
    expect((await gen.requestMore({ silent: true }))?.ok).toBe(true)
    expect(toast).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("replace: posts ?replace=true and retries a cooldown quietly until it succeeds", async () => {
    const toast = makeToast()
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(res(429, COOLDOWN))
      .mockResolvedValueOnce(res(429, COOLDOWN))
      .mockResolvedValueOnce(res(200, { count: 20 }))
    let t = 0
    const sleep = vi.fn(async (ms: number) => { t += ms })
    const gen = createFeedGeneration({ fetchImpl, toast, sleep, now: () => t })
    expect((await gen.requestMore({ replace: true }))?.kind).toBe("ready")
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(fetchImpl.mock.calls[0][0]).toBe("/api/recommendations/generate?replace=true")
    expect(sleep).toHaveBeenCalledWith(3000)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("replace: gives up after the retry window and reports the cooldown once", async () => {
    const toast = makeToast()
    const fetchImpl = vi.fn(async () => res(429, COOLDOWN))
    let t = 0
    const gen = createFeedGeneration({ fetchImpl, toast, sleep: async (ms: number) => { t += ms }, now: () => t })
    expect((await gen.requestMore({ replace: true }))?.kind).toBe("cooldown")
    expect(fetchImpl.mock.calls.length).toBeGreaterThan(2)
    expect(t).toBeGreaterThanOrEqual(35_000)
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it("release() frees the guard and the abandoned run no longer flips generating", async () => {
    const resolvers: Array<(r: Response) => void> = []
    const fetchImpl = vi.fn(() => new Promise<Response>((r) => { resolvers.push(r) }))
    const gen = createFeedGeneration({ fetchImpl, toast: makeToast() })
    const abandoned = gen.requestMore({ silent: true })
    gen.release()
    const second = gen.requestMore({ silent: true })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    resolvers[0](res(200, { count: 1 }))
    await abandoned
    expect(gen.generating).toBe(true) // second still in flight
    resolvers[1](res(200, { count: 1 }))
    await second
    expect(gen.generating).toBe(false)
  })

  it("#175 Y3-f/g: release() reports generating=false and silences the abandoned run's toast", async () => {
    let resolve: (r: Response) => void = () => {}
    const fetchImpl = vi.fn(() => new Promise<Response>((r) => { resolve = r }))
    const toast = makeToast()
    const changes: boolean[] = []
    const gen = createFeedGeneration({ fetchImpl, toast, onGeneratingChange: (g) => changes.push(g) })
    const run = gen.requestMore()
    gen.release()
    expect(changes).toEqual([true, false])
    resolve(res(500, { error: "boom" }))
    await run
    expect(toast.error).not.toHaveBeenCalled()
    expect(changes).toEqual([true, false])
  })
})

describe("loadFirstFeed", () => {
  const OUTAGE = "Our music source isn't answering right now. Try again in a few minutes."
  const SLOW = { action: "error", message: "Still working on your feed. Refresh in a moment." }
  const DOWN = { action: "error", message: OUTAGE }
  const reply = (status: number, body: object) => new Response(JSON.stringify(body), { status })
  /** The loader's own POST hits the cooldown of onboarding's build, and no card ever arrives. */
  const waiting = vi.fn(async (_url: unknown, init?: RequestInit) =>
    init?.method === "POST" ? reply(429, { error: "Please wait before generating more recommendations" }) : reply(200, { recommendations: [] }))
  const posts = () => waiting.mock.calls.filter((c) => c[1]?.method === "POST").length
  /** Onboarding's run, answered when the test says. */
  function onboarding() {
    let answer!: (r: Response) => void
    generateAhead(() => new Promise<Response>((resolve) => (answer = resolve)))
    return async (r: Response) => {
      answer(r)
      await new Promise((done) => setTimeout(done))
    }
  }
  function load() {
    const shown: unknown[] = []
    let cancelled = false
    const done = loadFirstFeed({ isCancelled: () => cancelled, show: (n) => shown.push(n), timeoutMs: 100, intervalMs: 10, fetchImpl: waiting as typeof fetch })
    return { shown, done, leave: () => void (cancelled = true) }
  }
  beforeEach(() => waiting.mockClear())

  it("shows the outage as soon as onboarding's build answers it, and only once (#236)", async () => {
    const answer = onboarding()
    const run = load()
    await new Promise((done) => setTimeout(done, 30))
    await answer(reply(503, { error: OUTAGE }))
    expect(run.shown).toEqual([DOWN]) // before the poll limit
    await run.done
    expect(run.shown).toEqual([DOWN])
    const again = load() // Try again does not hear the old failure
    await again.done
    expect(again.shown).toEqual([SLOW])
  })

  it("lets an outage that arrives after the poll gave up replace the waiting text", async () => {
    const answer = onboarding()
    const run = load()
    await run.done
    await answer(reply(503, { error: OUTAGE }))
    expect(run.shown).toEqual([SLOW, DOWN])
  })

  it("posts nothing when onboarding's build had already failed, also through a strict-mode remount", async () => {
    await onboarding()(reply(503, { error: OUTAGE }))
    const first = load()
    first.leave()
    const second = load()
    await Promise.all([first.done, second.done])
    expect([first.shown, second.shown, posts()]).toEqual([[], [DOWN], 0])
  })

  it("forgets onboarding's build once it has answered, though the screen that waited for it is gone", async () => {
    const answer = onboarding()
    const first = load()
    first.leave()
    await answer(reply(503, { error: OUTAGE }))
    const back = load()
    await back.done
    expect([first.shown, back.shown]).toEqual([[], [SLOW]])
  })

  it("ignores a failure nobody was there to hear, once it is old", async () => {
    await onboarding()(reply(503, { error: OUTAGE }))
    const real = Date.now.bind(Date)
    const later = vi.spyOn(Date, "now").mockImplementation(() => real() + 31_000)
    const run = load()
    await run.done
    later.mockRestore()
    expect(run.shown).toEqual([SLOW])
  })

  it("keeps waiting when onboarding's build ended any other way", async () => {
    await onboarding()(reply(200, { count: 5 }))
    const run = load()
    await run.done
    expect(run.shown).toEqual([SLOW])
  })
})
