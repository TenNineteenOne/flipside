/**
 * The outbound-call module: one per outside source, built here. Each source
 * (iTunes, Deezer, MusicBrainz, Last.fm) is an adapter that picks its policy;
 * this module owns how the policy is applied:
 *
 *   gate     — token bucket (sustained rate), concurrency cap, and a minimum
 *              gap between dispatches. The gap is TRUE spacing: each dispatch
 *              reserves its own start time, so a same-tick burst goes out one
 *              gap apart instead of together. `looseSpacing` keeps the old
 *              meaning instead (callers arriving together go out together).
 *   breaker  — optional. While open, calls are skipped (no fetch, no count);
 *              after the cooldown every caller is let through until one result
 *              lands (success closes, failure re-opens).
 *   counter  — optional, for `[gen-timing]`; ticks once per dispatched call.
 *   gate-only — a call that keeps the gate but bypasses breaker and counter
 *              (user clicks and playback must neither trip nor be stopped by
 *              the breaker that blanks previews).
 *
 * What counts as a breaker failure is the source's rule: the adapter reports
 * it through the `report` handed to its call. Wrap ONLY the network fetch so
 * cache hits pay nothing. Instances are process-wide per source.
 */

export interface OutboundOptions {
  /** Max simultaneous in-flight calls. */
  maxConcurrency: number
  /** Token bucket bounding the sustained rate. Omit for no rate bound. */
  bucket?: { capacity: number; ratePerSec: number }
  /** Minimum gap (ms) between successive dispatch starts. Omit for none. */
  minIntervalMs?: number
  /**
   * The old `createLimiter` gap: callers arriving in the same tick all see one
   * deadline and go out together after one wait (only the concurrency cap
   * bounds them), so the gap does not hold in a burst.
   * shortcut: iTunes and Deezer keep this because true spacing made the Feed
   * bench slower (#350: tier 1 +20-60 ms, background +365 ms on cold builds);
   * drop it when Flux decides the #142 gap should hold in bursts.
   */
  looseSpacing?: boolean
  /** Consecutive failures before the breaker opens, and how long it stays open. Omit for no breaker. */
  breaker?: { failureThreshold: number; cooldownMs: number }
  /** Ticks once per dispatched (non-gate-only) call. */
  count?: () => void
  /** Injectable clock (ms). Defaults to Date.now. */
  now?: () => number
  /** Injectable sleep. Defaults to setTimeout. */
  sleep?: (ms: number) => Promise<void>
}

/** How the adapter tells the breaker what one call's outcome means (no-ops for gate-only calls). */
export interface Report {
  success(): void
  failure(): void
}

export interface RunOptions<T> {
  /** Keep the gate; skip the breaker and the counter. */
  gateOnly?: boolean
  /** The answer while the breaker is open (no request is made). */
  ifOpen?: () => T
  /** Once aborted, a call still waiting for its turn leaves the queue with the abort reason: not sent, not counted, no token taken. */
  signal?: AbortSignal
}

export interface Outbound {
  run<T>(fn: (report: Report) => Promise<T>, opts?: RunOptions<T>): Promise<T>
}

/** What a gate-only user (no breaker report) needs; every `Outbound` is one. */
export interface Gate {
  run<T>(fn: () => Promise<T>, opts?: { signal?: AbortSignal }): Promise<T>
}

/** Pure token bucket: tokens refill continuously at `ratePerSec` up to `capacity`. */
class TokenBucket {
  private tokens: number
  private lastRefill: number

  constructor(
    private readonly capacity: number,
    private readonly ratePerSec: number,
    private readonly clock: () => number = Date.now,
  ) {
    this.tokens = capacity
    this.lastRefill = clock()
  }

  private refill(now: number): void {
    if (now > this.lastRefill) {
      this.tokens = Math.min(this.capacity, this.tokens + ((now - this.lastRefill) / 1000) * this.ratePerSec)
      this.lastRefill = now
    }
  }

  tryConsume(now: number = this.clock()): boolean {
    this.refill(now)
    if (this.tokens < 1) return false
    this.tokens -= 1
    return true
  }

  msUntilNext(now: number = this.clock()): number {
    this.refill(now)
    return this.tokens >= 1 ? 0 : Math.ceil(((1 - this.tokens) / this.ratePerSec) * 1000)
  }
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const noReport: Report = { success() {}, failure() {} }

export function createOutbound(opts: OutboundOptions): Outbound {
  const now = opts.now ?? Date.now
  const sleep = opts.sleep ?? realSleep
  const { maxConcurrency, minIntervalMs } = opts
  const bucket = opts.bucket ? new TokenBucket(opts.bucket.capacity, opts.bucket.ratePerSec, now) : null

  // Tokens are taken one acquirer at a time, FIFO, so waiters don't race for a single token.
  let tokenTail: Promise<void> = Promise.resolve()
  async function acquireToken(signal?: AbortSignal): Promise<void> {
    if (!bucket) return
    const prior = tokenTail
    let done!: () => void
    tokenTail = new Promise<void>((resolve) => (done = resolve))
    await prior
    try {
      while (!signal?.aborted && !bucket.tryConsume()) await sleep(bucket.msUntilNext())
    } finally {
      done()
    }
  }

  // A slot is handed straight to the next waiter on release, so `active` never exceeds the cap.
  let active = 0
  const slotWaiters: Array<() => void> = []
  function acquireSlot(): Promise<void> {
    if (active < maxConcurrency) {
      active++
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => slotWaiters.push(resolve))
  }
  function releaseSlot(): void {
    const next = slotWaiters.shift()
    if (next) next()
    else active--
  }

  // True spacing: dispatches take turns (FIFO, after the slot) and each waits
  // one gap from the previous one's ACTUAL start, so a late timer never
  // shortens the next gap (MusicBrainz requires 1 req/s).
  let lastStart = -Infinity
  let spacingTail: Promise<void> = Promise.resolve()
  async function awaitSpacing(): Promise<void> {
    if (!minIntervalMs || opts.looseSpacing) return
    const prior = spacingTail
    let done!: () => void
    spacingTail = new Promise<void>((resolve) => (done = resolve))
    await prior
    try {
      const wait = lastStart + minIntervalMs - now()
      if (wait > 0) await sleep(wait)
      lastStart = now()
    } finally {
      done()
    }
  }

  let nextStart = -Infinity

  // Loose spacing (before the slot, as createLimiter had it): wait for the shared deadline, then push it on.
  async function awaitLooseSpacing(): Promise<void> {
    if (!minIntervalMs || !opts.looseSpacing) return
    const wait = nextStart - now()
    if (wait > 0) await sleep(wait)
    nextStart = Math.max(now(), nextStart) + minIntervalMs
  }

  // Breaker: closed (openUntil 0), open (now < openUntil), half-open (cooldown over).
  let failures = 0
  let openUntil = 0
  const breakerReport: Report = {
    success() {
      failures = 0
      openUntil = 0
    },
    failure() {
      // The run of failures only resets on a success, so a failed half-open call re-opens it too.
      if (++failures >= opts.breaker!.failureThreshold) openUntil = now() + opts.breaker!.cooldownMs
    },
  }

  return {
    async run<T>(fn: (report: Report) => Promise<T>, runOpts: RunOptions<T> = {}): Promise<T> {
      const guarded = !!opts.breaker && !runOpts.gateOnly
      if (guarded && openUntil !== 0 && now() < openUntil) {
        if (!runOpts.ifOpen) throw new Error("outbound breaker open")
        return runOpts.ifOpen()
      }
      const { signal } = runOpts
      await acquireToken(signal)
      signal?.throwIfAborted()
      await awaitLooseSpacing()
      await acquireSlot()
      try {
        await awaitSpacing()
        signal?.throwIfAborted() // gave up while waiting for a slot: its token is spent, but nothing is sent or counted
        if (!runOpts.gateOnly) opts.count?.()
        return await fn(guarded ? breakerReport : noReport)
      } finally {
        releaseSlot()
      }
    },
  }
}
