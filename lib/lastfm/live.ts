/**
 * The one live Last.fm call, for both adapters: artists and tags (`./index`) and listening history
 * (`@/lib/history/lastfm`). It owns the API key lookup, the base URL, the process-wide gate, the counter tick at
 * dispatch, the timeout, the 403 warning and the reading of an answer: it resolves only with a readable 2xx body
 * that carries no Last.fm error code, and THROWS a `LastfmCallError` (HTTP status + Last.fm code) for anything
 * else. A caller that reads a code as an answer (6 = not found) catches it. Wrap only the network fetch: cache
 * hits never reach it, so it adds no latency on warm reads.
 *
 * The gate. Last.fm rate-limits per originating IP (~5 req/s averaged); a cold generation burst (the Left-field
 * rail's leaf-tag sample + similar/getInfo resolution) can fire far more than that at once. Two bounds:
 *
 *   1. Token bucket (runaway-guard ceiling: ~20 req/s sustained, ~200 burst) — caps the sustained OUTBOUND
 *      request rate (#150).
 *   2. Concurrency cap (≤12 in-flight) — caps simultaneous open sockets, so a slow endpoint can't accumulate
 *      unbounded in-flight requests. (Earlier finding: bounding the leaf-tag burst to ≤12 concurrent kept calls
 *      under ~1s vs multi-second stalls when firing ~34 at once.)
 *
 * Per-process is acceptable at pre-release scale; a true per-IP/distributed limiter is deferred (single Vercel
 * region, low concurrency).
 */

import { createOutbound, type Gate, type OutboundOptions } from "@/lib/outbound-call"

/**
 * Sustained outbound rate, requests/second. Tuned (#150) as a RUNAWAY-GUARD, not
 * a tight shaper: the concurrency cap below is the real in-the-moment protection;
 * this rate is set high enough that normal generations don't throttle but a
 * runaway loop still can't hammer Last.fm. Measured basis: at 10/s a 220-call
 * generation incurred ~8s of throttle wait (~19%); 20/s + 50 burst clears that
 * (peak arrival ~5/s, well under the ceiling). Last.fm's real limit is a 5-min
 * AVERAGE of ~5/s, and at pre-release scale (sparse generations) the average sits
 * ~2/s — so in-burst headroom is large. RATCHET this DOWN toward ~5/s as the user
 * base grows and 5-minute averages rise (and as #151 pre-warm cuts live calls).
 */
const RATE_PER_SEC = 20
/**
 * Bucket capacity — the largest burst allowed before throttling. Sized to one
 * cold generation's blocking window (~130–190 live calls: seeds' similars +
 * the primary, bleed and far getInfo resolves, 2026-11-12 bench). At 50 the
 * bucket throttled every cold build to 20/s mid-resolve, which pushed the
 * adjacent bleed past its wait budget (no bleed picks at all). Last.fm's limit
 * is a 5-minute AVERAGE (~5/s ≈ 1500 calls), so a 200-call burst stays inside
 * it; the 12-wide concurrency cap and the 20/s sustained rate are unchanged.
 */
const BUCKET_CAPACITY = 200
/** Max simultaneous in-flight Last.fm fetches. */
const MAX_CONCURRENCY = 12

/** The gate's policy; the bench builds its own gate from it. */
export const LASTFM_GATE = {
  bucket: { capacity: BUCKET_CAPACITY, ratePerSec: RATE_PER_SEC },
  maxConcurrency: MAX_CONCURRENCY,
} satisfies OutboundOptions

const defaultGate: Gate = createOutbound(LASTFM_GATE)

export const LASTFM_BASE = "https://ws.audioscrobbler.com/2.0"

/** Last.fm sends a lone result as an object, not a one-element array. */
export function asArray<T>(v: T | T[] | null | undefined): T[] {
  return Array.isArray(v) ? v : v ? [v] : []
}

/** A live call that did not answer: `code` is Last.fm's error code when the body carried one. */
export class LastfmCallError extends Error {
  constructor(
    readonly status: number,
    readonly code?: number,
    readonly detail?: string,
    message = `HTTP ${status}`,
  ) {
    super(message)
  }
}

export interface LiveDeps {
  /** Read at call time (tests stub the env). Default: process.env.LASTFM_API_KEY. */
  apiKey?: () => string | undefined
  /** Default: the global fetch, resolved at call time (so spies/stubs apply). */
  fetch?: typeof fetch
  /** Default: the process-wide Last.fm gate. */
  limiter?: Gate
}

export interface Live {
  hasKey(): boolean
  /**
   * One gated, counted request. `url` builds the full address from the key (each endpoint keeps its own
   * byte-identical URL). Resolves with the parsed body; THROWS on a missing key (before any request), a network
   * error or timeout, a non-2xx, an unreadable body, or a Last.fm error code (`LastfmCallError`).
   */
  call(method: string, url: (key: string) => string, timeoutMs: number, count: () => void): Promise<Record<string, unknown>>
}

// A bad or suspended key fails every call: say which, once per process.
let refusalWarned = false

export function createLive(deps: LiveDeps = {}): Live {
  const apiKey = deps.apiKey ?? (() => process.env.LASTFM_API_KEY)
  const doFetch: typeof fetch = deps.fetch ?? ((input, init) => fetch(input, init))
  const gate = deps.limiter ?? defaultGate
  return {
    hasKey: () => !!apiKey(),
    async call(method, url, timeoutMs, count) {
      const key = apiKey()
      if (!key) throw new Error("Last.fm API key is not configured")
      const res = await gate.run(() => {
        count()
        return doFetch(url(key), { signal: AbortSignal.timeout(timeoutMs) })
      })
      const body = (await res.json().catch(() => null)) as { error?: number; message?: string } | null
      // 10 = invalid key, 26 = suspended, 29 = rate limit; 17 is a user who hides their history, not a refusal.
      if (res.status === 403 && body?.error !== 17 && !refusalWarned) {
        refusalWarned = true
        console.error(`[lfm] refused status=403 error=${body?.error ?? "?"} message="${body?.message ?? ""}"`)
      }
      const fail = (message: string) => new LastfmCallError(res.status, body?.error || undefined, body?.message, `lastfm ${method} ${message}`)
      // An error code wins over the HTTP status (Last.fm sends error 6 with a 200 and with a 404).
      if (body?.error) throw fail(`error ${body.error}${body.message ? ` ${body.message}` : ""}`)
      if (!res.ok) throw fail(`HTTP ${res.status}`)
      // A 200 that isn't JSON (an HTML page, a cut-off body) is a failure, not an empty answer.
      if (!body || typeof body !== "object") throw fail("unreadable body")
      return body as Record<string, unknown>
    },
  }
}
