import { describe, it, expect } from "vitest"
import { runLastfm } from "./limit"

// The gate itself (bucket, concurrency, spacing) is tested once, at lib/outbound-call.test.ts.
describe("runLastfm (production singleton)", () => {
  it("runs and returns results within the burst capacity (no rate wait)", async () => {
    // ≤ capacity calls => admitted instantly, exercising the real exported gate.
    const results = await Promise.all([
      runLastfm(async () => 1),
      runLastfm(async () => 2),
      runLastfm(async () => 3),
    ])
    expect(results.sort()).toEqual([1, 2, 3])
  })
})
