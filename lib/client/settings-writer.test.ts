import { describe, it, expect, vi, afterEach } from "vitest"
import { createSettingsWriter, flushOnPageHide } from "./settings-writer"

afterEach(() => { vi.useRealTimers() })

/** A send that waits until `release()` and records when it starts and ends. */
function gated(log: string[], name: string, fail = false) {
  let release!: () => void
  const done = new Promise<void>((r) => { release = r })
  const send = vi.fn(async (keepalive: boolean) => {
    log.push(`start ${name}${keepalive ? " keepalive" : ""}`)
    await done
    log.push(`end ${name}`)
    if (fail) throw new Error(`${name} failed`)
  })
  return { send, release }
}

const ok = (log: string[], name: string) => async (keepalive: boolean) => { log.push(`send ${name}${keepalive ? " keepalive" : ""}`) }
const fail = (log: string[], name: string) => async () => { log.push(`send ${name}`); throw new Error(`${name} failed`) }
const tick = () => new Promise((r) => setTimeout(r, 0))

describe("createSettingsWriter", () => {
  it("shows a value at once; a key never set reads undefined (callers fall back to their initial value)", () => {
    const w = createSettingsWriter([["seed:a", "A"]])
    expect(w.store.get("fameLevel")).toBeUndefined()
    void w.set("fameLevel", 3, async () => {})
    expect(w.store.get("fameLevel")).toBe(3)
    expect(w.store.get("seed:a")).toBe("A")
  })

  it("a seed whose removal failed comes back where it was, not at the end of the list", async () => {
    const log: string[] = []
    const w = createSettingsWriter([["seed:a", "A"], ["seed:b", "B"], ["seed:c", "C"]])
    const removed = w.set("seed:b", undefined, fail(log, "remove b"))
    expect([...w.store.snapshot().keys()]).toEqual(["seed:a", "seed:c"])
    expect((await removed)?.ok).toBe(false)
    expect([...w.store.snapshot().keys()]).toEqual(["seed:a", "seed:b", "seed:c"])
  })

  it("a seed whose removal succeeded is forgotten: adding it again puts it at the end", async () => {
    const log: string[] = []
    const w = createSettingsWriter([["seed:a", "A"], ["seed:b", "B"], ["seed:c", "C"]])
    await w.set("seed:a", undefined, ok(log, "remove a"))
    await w.set("seed:a", "A", ok(log, "add a"))
    expect([...w.store.snapshot().keys()]).toEqual(["seed:b", "seed:c", "seed:a"])
  })

  it("saves of one key run in call order: a slow older save ends before the newer one starts (#349)", async () => {
    const log: string[] = []
    const w = createSettingsWriter()
    const first = gated(log, "1")
    void w.set("selectedGenres", ["a"], first.send)
    const last = w.set("selectedGenres", ["a", "b"], ok(log, "2"))
    await tick()
    expect(log).toEqual(["start 1"])
    first.release()
    expect(await last).toEqual({ ok: true, newest: true })
    expect(log).toEqual(["start 1", "end 1", "send 2"])
    expect(w.store.get("selectedGenres")).toEqual(["a", "b"])
  })

  it("other keys don't wait", async () => {
    const log: string[] = []
    const w = createSettingsWriter()
    void w.set("fameLevel", 1, gated(log, "fame").send)
    await w.set("preferredMusicPlatform", "spotify", ok(log, "platform"))
    expect(log).toEqual(["start fame", "send platform"])
  })

  it("debounced: only the newest value within the quiet time is sent; the replaced one resolves undefined", async () => {
    vi.useFakeTimers()
    const log: string[] = []
    const w = createSettingsWriter()
    const a = w.set("fameLevel", 1, ok(log, "1"), 400)
    await vi.advanceTimersByTimeAsync(300)
    const b = w.set("fameLevel", 2, ok(log, "2"), 400)
    await vi.advanceTimersByTimeAsync(399)
    expect(log).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(await a).toBeUndefined()
    expect(await b).toEqual({ ok: true, newest: true })
    expect(log).toEqual(["send 2"])
  })

  it("a replaced value was never saved: a failure after it rolls back past it", async () => {
    vi.useFakeTimers()
    const log: string[] = []
    const w = createSettingsWriter()
    await w.set("fameLevel", 1, ok(log, "1"))
    void w.set("fameLevel", 2, ok(log, "2"), 400)
    const last = w.set("fameLevel", 3, fail(log, "3"), 400)
    await vi.advanceTimersByTimeAsync(400)
    expect(await last).toMatchObject({ ok: false, newest: true })
    expect(w.store.get("fameLevel")).toBe(1)
    expect(log).toEqual(["send 1", "send 3"])
  })

  it("a failed save rolls back to the last confirmed value, or to none (the caller's initial value)", async () => {
    const log: string[] = []
    const w = createSettingsWriter()
    expect(await w.set("fameLevel", 1, fail(log, "1"))).toMatchObject({ ok: false, newest: true, error: new Error("1 failed") })
    expect(w.store.get("fameLevel")).toBeUndefined()
    await w.set("fameLevel", 2, ok(log, "2"))
    await w.set("fameLevel", 3, fail(log, "3"))
    expect(w.store.get("fameLevel")).toBe(2)
  })

  it("a seed artist present at the start comes back when its removal fails", async () => {
    const w = createSettingsWriter([["seed:a", "A"], ["seed:b", "B"]])
    await w.set("seed:a", undefined, async () => { throw new Error("500") })
    expect([...w.store.snapshot()]).toEqual([["seed:a", "A"], ["seed:b", "B"]]) // back in its place
  })

  it("an older save's failure doesn't roll back a newer queued one; the newer one's outcome decides", async () => {
    const log: string[] = []
    const w = createSettingsWriter()
    await w.set("fameLevel", 1, ok(log, "confirmed"))
    const first = gated(log, "2", true)
    const second = gated(log, "3", true)
    const older = w.set("fameLevel", 2, first.send)
    const newer = w.set("fameLevel", 3, second.send)
    first.release()
    expect(await older).toMatchObject({ ok: false, newest: false })
    expect(w.store.get("fameLevel")).toBe(3) // still the newer value
    second.release()
    expect(await newer).toMatchObject({ ok: false, newest: true })
    expect(w.store.get("fameLevel")).toBe(1) // back to the last confirmed one
  })

  it("an older failure while a newer value waits out its debounce doesn't roll back either", async () => {
    vi.useFakeTimers()
    const log: string[] = []
    const w = createSettingsWriter()
    const first = gated(log, "1", true)
    const older = w.set("fameLevel", 1, first.send)
    const newer = w.set("fameLevel", 4, ok(log, "4"), 400)
    first.release()
    expect(await older).toMatchObject({ ok: false, newest: false })
    expect(w.store.get("fameLevel")).toBe(4)
    await vi.advanceTimersByTimeAsync(400)
    expect(await newer).toEqual({ ok: true, newest: true })
    expect(log).toEqual(["start 1", "end 1", "send 4"])
  })

  it("flush sends a waiting value now; leaving the page flushes every key with keepalive, after the save in flight (#349)", async () => {
    vi.useFakeTimers()
    const log: string[] = []
    const w = createSettingsWriter()
    const inFlight = gated(log, "genres 1")
    void w.set("selectedGenres", ["a"], inFlight.send)
    const genres = w.set("selectedGenres", ["a", "b"], ok(log, "genres 2"), 400)
    const fame = w.set("fameLevel", 2, ok(log, "fame"), 400)
    w.flush(undefined, true)
    await vi.advanceTimersByTimeAsync(0)
    expect(log).toEqual(["start genres 1", "send fame keepalive"])
    inFlight.release()
    expect(await genres).toEqual({ ok: true, newest: true })
    expect(await fame).toEqual({ ok: true, newest: true })
    expect(log).toEqual(["start genres 1", "send fame keepalive", "end genres 1", "send genres 2 keepalive"])
    await vi.advanceTimersByTimeAsync(1000)
    expect(log).toHaveLength(4) // the debounce timers were cancelled: nothing is sent twice
  })

  it("flush(key) sends only that key", async () => {
    vi.useFakeTimers()
    const log: string[] = []
    const w = createSettingsWriter()
    void w.set("fameLevel", 2, ok(log, "fame"), 400)
    void w.set("selectedGenres", ["a"], ok(log, "genres"), 400)
    w.flush("fameLevel")
    await vi.advanceTimersByTimeAsync(0)
    expect(log).toEqual(["send fame"])
  })

  it("closing the tab sends a waiting value at once even while an older save of the key is still in flight, and never twice (#349)", async () => {
    vi.useFakeTimers()
    const log: string[] = []
    const w = createSettingsWriter()
    const page = new EventTarget()
    flushOnPageHide(w, page)
    const inFlight = gated(log, "genres 1")
    void w.set("selectedGenres", ["a"], inFlight.send)
    const second = w.set("selectedGenres", ["a", "b"], ok(log, "genres 2"), 400)
    page.dispatchEvent(new Event("pagehide"))
    await vi.advanceTimersByTimeAsync(0)
    expect([...log].sort()).toEqual(["send genres 2 keepalive", "start genres 1"]) // not behind the one in flight: the page is going
    inFlight.release()
    expect(await second).toEqual({ ok: true, newest: true })
    await vi.advanceTimersByTimeAsync(1000)
    expect([...log].sort()).toEqual(["end genres 1", "send genres 2 keepalive", "start genres 1"])
  })

  it("closing the tab (pagehide) sends a value still inside its debounce, with keepalive; after stopping, nothing is sent (#349)", async () => {
    vi.useFakeTimers()
    const log: string[] = []
    const w = createSettingsWriter()
    const page = new EventTarget()
    const stop = flushOnPageHide(w, page)
    void w.set("fameLevel", 2, ok(log, "fame"), 400)
    page.dispatchEvent(new Event("pagehide"))
    await vi.advanceTimersByTimeAsync(0)
    expect(log).toEqual(["send fame keepalive"])
    stop()
    void w.set("fameLevel", 3, ok(log, "fame 3"), 400)
    page.dispatchEvent(new Event("pagehide"))
    await vi.advanceTimersByTimeAsync(0)
    expect(log).toHaveLength(1)
  })
})
