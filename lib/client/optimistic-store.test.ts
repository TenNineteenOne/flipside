import { describe, it, expect } from "vitest"
import { createOptimisticStore, REPLACED } from "./optimistic-store"

const flush = () => new Promise((r) => setTimeout(r, 0))

describe("optimistic store order", () => {
  /** A send that settles when the test says so. */
  const gate = () => {
    let settle!: (ok: boolean) => void
    const send = () => new Promise<void>((res, rej) => (settle = (ok) => (ok ? res() : rej(new Error("x")))))
    return { send: () => send(), settle: (ok: boolean) => settle(ok) }
  }

  it("a key removed and put back before the removal answers keeps its place while it is shown", async () => {
    const store = createOptimisticStore<true>([["a", true], ["b", true], ["c", true]])
    const remove = gate()
    const putBack = gate()
    const other = gate()
    store.optimistic("b", undefined, remove.send)
    store.optimistic("b", true, putBack.send)
    store.optimistic("c", undefined, other.send)
    await flush()
    remove.settle(true) // the server forgot b; b is still on screen (put back, pending)
    await flush()
    other.settle(false) // c comes back: the map is re-sorted
    await flush()
    expect([...store.snapshot().keys()]).toEqual(["a", "b", "c"])
    putBack.settle(true)
    await flush()
    expect([...store.snapshot().keys()]).toEqual(["a", "b", "c"])
  })
  it("a key whose add failed is forgotten: added again later, it goes to the end", async () => {
    const store = createOptimisticStore<true>([["a", true]])
    await store.optimistic("d", true, async () => { throw new Error("x") })
    await store.optimistic("e", true, async () => {})
    await store.optimistic("d", true, async () => {})
    expect([...store.snapshot().keys()]).toEqual(["a", "e", "d"])
  })

  it("a send that resolves REPLACED neither confirms nor rolls back; the value after it decides", async () => {
    const store = createOptimisticStore<number>([["k", 1]])
    let fail!: () => void
    const replaced = store.optimistic("k", 2, async () => REPLACED)
    const newer = store.optimistic("k", 3, () => new Promise<void>((_, rej) => (fail = () => rej(new Error("500")))))
    expect(await replaced).toBe(REPLACED)
    expect(store.get("k")).toBe(3) // not rolled back under the newer value
    expect(store.confirmed("k")).toBe(1) // 2 was never sent
    await flush()
    fail()
    expect(await newer).toBe(false)
    expect(store.get("k")).toBe(1) // back past the replaced value to the confirmed one
  })
})
