/** Process-wide concurrency gate for live Deezer calls (preview fallback, #280). */
import { createLimiter } from "@/lib/limiter"

const limiter = createLimiter({ maxConcurrency: 4, minIntervalMs: 100 })

export function runDeezer<T>(fn: () => Promise<T>): Promise<T> {
  return limiter.run(fn)
}
