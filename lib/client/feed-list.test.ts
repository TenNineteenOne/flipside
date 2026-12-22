import { describe, it, expect, vi } from "vitest"
import { createFeedList } from "./feed-list"
import { createRegenerate } from "./regenerate"
import type { GenerateResult } from "./feed-generation"

const art = (id: string) => ({ id })
const ids = (l: Array<{ id: string }>) => l.map((a) => a.id).join(",")

/**
 * The Feed's list wired to Regenerate the way FeedClient wires them (swap and wait go through the list, then restart
 * the poller), with a stand-in poller: `append` is what its onAppend gets.
 */
function feed(start: string[], rated: string[]) {
  let recs = start.map(art)
  const list = createFeedList<{ id: string }>({ update: (next) => { recs = next(recs) }, rated: () => new Set(rated) })
  const restart = vi.fn()
  const regenerate = (r: GenerateResult, fresh: Array<{ id: string }> | null) =>
    createRegenerate<{ id: string }>({
      requestMore: async () => r,
      alive: () => true,
      fetchList: async () => fresh && { list: fresh },
      shownIds: () => recs.map((a) => a.id),
      ratedIds: () => rated,
      toast: () => {},
      signIn: () => {},
      swap: (f) => { list.swap(f); restart(f.map((a) => a.id)) },
      wait: (seen, target) => { list.wait(); restart(seen, target) },
      refresh: () => {},
      sendPlaylist: () => {},
    })("only")
  return { list, restart, regenerate, shown: () => ids(recs), append: (more: string[]) => list.append(more.map(art)) }
}
const LOST: GenerateResult = { kind: "error", status: 0, ok: false, body: {} }
const READY: GenerateResult = { kind: "ready", status: 200, ok: true, body: {} }

describe("Feed list across a Regenerate", () => {
  it("after a wait, the first new cards take the unrated cards' place (rated stay); later ones go at the end", async () => {
    const f = feed(["r1", "o1", "o2"], ["r1"])
    await f.regenerate(LOST, null)
    expect(f.shown()).toBe("r1,o1,o2") // every card stays while it waits
    f.append(["n1", "n2"])
    expect(f.shown()).toBe("r1,n1,n2")
    f.append(["n3"])
    expect(f.shown()).toBe("r1,n1,n2,n3")
  })

  it("a wait that went idle, then a Regenerate that swaps: the poller's later cards are appended, not a replacement", async () => {
    const f = feed(["r1", "o1", "o2"], ["r1"])
    await f.regenerate(LOST, null) // the poller then finds nothing and stops
    await f.regenerate(READY, [art("n1"), art("n2")])
    expect(f.shown()).toBe("n1,n2")
    f.append(["n3"]) // the rest of that batch
    expect(f.shown()).toBe("n1,n2,n3")
  })

  it("without a Regenerate, new cards only ever go at the end", () => {
    const f = feed(["r1", "o1"], ["r1"])
    f.append(["n1", "o1"])
    expect(f.shown()).toBe("r1,o1,n1")
  })
})
