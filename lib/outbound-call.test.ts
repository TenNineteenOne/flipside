import { describe, it, expect, vi, afterEach } from "vitest"
import { createOutbound } from "./outbound-call"

afterEach(() => vi.useRealTimers())

describe("outbound call — gate", () => {
  it("spaces a same-tick burst one gap apart (true spacing, #142)", async () => {
    vi.useFakeTimers()
    const t0 = Date.now()
    const out = createOutbound({ maxConcurrency: 5, minIntervalMs: 50 })
    const starts: number[] = []
    const all = Promise.all(Array.from({ length: 4 }, () => out.run(async () => { starts.push(Date.now() - t0) })))
    await vi.advanceTimersByTimeAsync(500)
    await all
    expect(starts).toEqual([0, 50, 100, 150])
  })

  it("measures each gap from the previous call's actual start, so a late timer never shortens it", async () => {
    let t = 0
    let late = 5 // the first timer fires 5 ms late, the rest on time
    const out = createOutbound({
      maxConcurrency: 1,
      minIntervalMs: 1000,
      now: () => t,
      sleep: async (ms) => { t += ms + late; late = 0 },
    })
    const starts: number[] = []
    for (let i = 0; i < 3; i++) await out.run(async () => { starts.push(t) })
    await Promise.all(Array.from({ length: 3 }, () => out.run(async () => { starts.push(t) })))
    const gaps = starts.slice(1).map((s, i) => s - starts[i])
    expect(gaps.every((g) => g >= 1000)).toBe(true)
  })

  it("looseSpacing: a same-tick burst goes out together after one wait (the old createLimiter gap)", async () => {
    vi.useFakeTimers()
    const t0 = Date.now()
    const out = createOutbound({ maxConcurrency: 5, minIntervalMs: 50, looseSpacing: true })
    const starts: number[] = []
    const all = Promise.all(Array.from({ length: 4 }, () => out.run(async () => { starts.push(Date.now() - t0) })))
    await vi.advanceTimersByTimeAsync(500)
    await all
    expect(starts).toEqual([0, 50, 50, 50])
  })

  it("waits only out the rest of the gap, and not at all once it has passed", async () => {
    vi.useFakeTimers()
    const out = createOutbound({ maxConcurrency: 1, minIntervalMs: 1000 })
    const t0 = Date.now()
    await out.run(async () => {})
    expect(Date.now() - t0).toBe(0) // first call goes at once
    await vi.advanceTimersByTimeAsync(300)
    const second = out.run(async () => Date.now() - t0)
    await vi.advanceTimersByTimeAsync(1000)
    expect(await second).toBe(1000)
    await vi.advanceTimersByTimeAsync(5000)
    const third = out.run(async () => Date.now() - t0)
    await vi.advanceTimersByTimeAsync(0)
    expect(await third).toBe(6300)
  })

  it("never runs more than maxConcurrency at once and frees the slot when a call throws", async () => {
    const out = createOutbound({ maxConcurrency: 3 })
    let active = 0
    let peak = 0
    const outcomes = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        out.run(async () => {
          active++
          peak = Math.max(peak, active)
          await new Promise((r) => setTimeout(r, 2))
          active--
          if (i % 2) throw new Error(`boom ${i}`)
          return i
        }),
      ),
    )
    expect(peak).toBe(3)
    expect(outcomes.filter((o) => o.status === "rejected")).toHaveLength(10)
    await expect(out.run(async () => "ok")).resolves.toBe("ok")
  })

  it("token bucket: a burst up to capacity is free, then one call per 1/rate", async () => {
    let t = 0
    const sleeps: number[] = []
    const out = createOutbound({
      maxConcurrency: 100,
      bucket: { capacity: 4, ratePerSec: 4 },
      now: () => t,
      sleep: async (ms) => { sleeps.push(ms); t += ms },
    })
    await Promise.all(Array.from({ length: 8 }, () => out.run(async () => {})))
    expect(sleeps).toEqual([250, 250, 250, 250])
  })
})

describe("outbound call — a caller that gives up while queued", () => {
  it("is neither sent nor counted, and leaves its token to the next caller", async () => {
    vi.useFakeTimers()
    const count = vi.fn()
    const out = createOutbound({ maxConcurrency: 5, bucket: { capacity: 1, ratePerSec: 1 }, count })
    await out.run(async () => {}) // the burst is spent
    const stop = new AbortController()
    const fn = vi.fn(async () => "sent")
    const gaveUp = out.run(fn, { signal: stop.signal }).catch((e: Error) => e.message)
    setTimeout(() => stop.abort(new Error("gave up")), 500)
    let nextAt = 0
    const next = out.run(async () => { nextAt = Date.now() })
    const t0 = Date.now()
    await vi.advanceTimersByTimeAsync(3000)
    expect(await gaveUp).toBe("gave up")
    await next
    expect(fn).not.toHaveBeenCalled()
    expect(count).toHaveBeenCalledTimes(2) // the first call and `next`
    expect(nextAt - t0).toBeLessThanOrEqual(1000) // the token the quitter waited for
  })
})

describe("outbound call — breaker, counter, gate-only", () => {
  function source() {
    let t = 0
    const count = vi.fn()
    const out = createOutbound({ maxConcurrency: 5, breaker: { failureThreshold: 3, cooldownMs: 60_000 }, count, now: () => t })
    const fn = vi.fn(async (r: { success(): void; failure(): void }, ok: boolean) => { if (ok) r.success(); else r.failure(); return ok ? "ok" : "fail" })
    const call = (ok: boolean, gateOnly = false) => out.run((r) => fn(r, ok), { gateOnly, ifOpen: () => "skipped" })
    return { call, fn, count, at: (ms: number) => { t = ms } }
  }

  it("opens after the threshold of consecutive failures: skipped calls make no request and are not counted", async () => {
    const s = source()
    for (let i = 0; i < 3; i++) await s.call(false)
    expect(s.count).toHaveBeenCalledTimes(3)
    expect(await s.call(true)).toBe("skipped")
    expect(s.fn).toHaveBeenCalledTimes(3)
    expect(s.count).toHaveBeenCalledTimes(3)
  })

  it("a success resets the run of failures", async () => {
    const s = source()
    await s.call(false)
    await s.call(false)
    await s.call(true)
    await s.call(false)
    await s.call(false)
    expect(await s.call(true)).toBe("ok")
  })

  it("recovers after the cooldown: a success closes it, a failure re-opens it for another cooldown", async () => {
    const s = source()
    for (let i = 0; i < 3; i++) await s.call(false)
    s.at(59_999)
    expect(await s.call(true)).toBe("skipped")
    s.at(60_000)
    expect(await s.call(false)).toBe("fail") // half-open: let through, and the failure re-opens
    expect(await s.call(true)).toBe("skipped")
    s.at(120_000)
    expect(await s.call(true)).toBe("ok") // closed again
    expect(await s.call(false)).toBe("fail")
    expect(await s.call(true)).toBe("ok") // one failure after closing does not re-open
  })

  it("gate-only calls ignore an open breaker, are not counted, and their failures never trip it", async () => {
    const s = source()
    for (let i = 0; i < 5; i++) await s.call(false, true)
    expect(s.count).not.toHaveBeenCalled()
    expect(await s.call(true)).toBe("ok")
    for (let i = 0; i < 3; i++) await s.call(false)
    expect(await s.call(true)).toBe("skipped")
    expect(await s.call(true, true)).toBe("ok")
  })
})
