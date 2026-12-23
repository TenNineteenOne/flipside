/** The one Feed rule that is about calls, not tables. Everything else about the Feed list is in the `*.check.ts` files. */
import { expect, it, vi } from "vitest"
import { FeedQueue } from "."

it("FeedQueue.load reads the user and the queue side by side: both asked for before either answers", () => {
  const asked: string[] = []
  const never: unknown = new Proxy(() => {}, { get: (_t, p) => (p === "then" ? () => {} : never), apply: () => never })
  const client = { from: vi.fn((t: string) => (asked.push(t), never)) }
  void new FeedQueue(client as never, "u1").load()
  expect(asked).toEqual(["users", "recommendation_cache"])
})
