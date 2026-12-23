import { describe, it, expect, vi } from "vitest"
import { buildFeedbackDeleteUrl, buildSaveFetchInit, createArtistSignals, createOptimisticStore, hasFeedbackRow } from "./artist-signals"
import type { Signal } from "@/lib/signal"

/** A fetch whose calls resolve only when the test says so, in any order. */
function controlledFetch() {
  const calls: Array<{ url: string; init?: RequestInit; resolve: (ok: boolean) => void; reply: (status: number, json: unknown) => void }> = []
  const fetchImpl = vi.fn((url: string, init?: RequestInit) =>
    new Promise<Response>((res) => {
      calls.push({
        url, init,
        resolve: (ok) => res({ ok, status: ok ? 200 : 500, json: async () => ({}) } as Response),
        reply: (status, json) => res({ ok: status < 300, status, json: async () => json } as Response),
      })
    }),
  ) as unknown as typeof fetch
  return { fetchImpl, calls }
}
const flush = () => new Promise((r) => setTimeout(r, 0))
const body = (init?: RequestInit) => JSON.parse(String(init?.body))

function feedback(extra: Partial<Parameters<typeof createArtistSignals>[0]> = {}) {
  const f = controlledFetch()
  const toast = { error: vi.fn() }
  const c = createArtistSignals({ fetchImpl: f.fetchImpl, toast, ...extra })
  return { ...f, toast, c, sig: (id = "a") => c.verdicts.get(id) }
}
/** Take artist "a" through these verdicts, each confirmed by the server; the calls are then cleared. */
async function seed(f: Pick<ReturnType<typeof feedback>, "c" | "calls">, ...verdicts: Signal[]) {
  for (const v of verdicts) {
    const p = f.c.setSignal("a", v)
    await flush()
    f.calls.splice(0).forEach((x) => x.resolve(true))
    await p
  }
}

describe("feedback: optimistic before queue", () => {
  it("both taps show immediately; calls go out one at a time in tap order", async () => {
    const { c, calls, sig } = feedback()
    const t1 = c.setSignal("a", "thumbs_up")
    expect(sig()).toBe("thumbs_up")
    const t2 = c.setSignal("a", "thumbs_up") // toggle off — classified against what the user saw
    expect(sig()).toBeUndefined()
    await flush()
    expect(calls).toHaveLength(1)
    expect(calls[0].init?.method).toBe("POST")
    calls[0].resolve(true)
    await flush()
    expect(calls).toHaveLength(2)
    expect(calls[1].url).toBe("/api/feedback/a?signal=thumbs_up") // names what the device showed
    expect(calls[1].init?.method).toBe("DELETE")
    calls[1].resolve(true)
    expect(await Promise.all([t1, t2])).toEqual([true, true])
    expect(sig()).toBeUndefined()
  })

  it("tap/tap, first fails: visible stays on the later intent, which then succeeds", async () => {
    const { c, calls, sig, toast } = feedback()
    c.setSignal("a", "thumbs_up")
    const t2 = c.setSignal("a", "thumbs_down")
    await flush()
    calls[0].resolve(false)
    await flush()
    expect(sig()).toBe("thumbs_down") // not rolled back under the pending tap
    expect(toast.error).toHaveBeenCalledWith("Couldn't save feedback. Try again.")
    calls[1].resolve(true)
    await t2
    expect(sig()).toBe("thumbs_down")
  })

  it("tap/tap, second fails: falls back to the first (confirmed) value", async () => {
    const { c, calls, sig } = feedback()
    c.setSignal("a", "thumbs_up")
    const t2 = c.setSignal("a", "thumbs_down")
    await flush()
    calls[0].resolve(true)
    await flush()
    calls[1].resolve(false)
    await t2
    expect(sig()).toBe("thumbs_up")
  })

  it("Like fails, the un-like queued behind it: back to the original value, one toast, no DELETE (nothing to remove)", async () => {
    const { c, calls, sig, toast } = feedback()
    c.setSignal("a", "thumbs_up")
    const t2 = c.setSignal("a", "thumbs_up") // unlike
    await flush()
    calls[0].resolve(false)
    expect(await t2).toBe(true) // the server is where the user wanted
    expect(sig()).toBeUndefined()
    expect(calls).toHaveLength(1) // not a DELETE ?signal=thumbs_up the server would refuse (409)
    expect(toast.error.mock.calls).toEqual([["Couldn't save feedback. Try again."]])
  })



  it("other artists are independent", async () => {
    const { c, calls } = feedback()
    c.setSignal("a", "thumbs_up")
    c.setSignal("b", "thumbs_up")
    await flush()
    expect(calls).toHaveLength(2)
  })
})

describe("feedback: confirmed ops (History undo/unblock)", () => {
  it("Return to feed clears the verdict only after the server confirms; failure toasts and keeps it", async () => {
    const { c, calls, sig, toast } = feedback()
    c.setSignal("a", "thumbs_down")
    await flush()
    calls[0].resolve(true)
    const undo = c.returnToFeed("a", "thumbs_down")
    await flush()
    expect(sig()).toBe("thumbs_down") // still shown while undoing
    calls[1].resolve(false)
    expect(await undo).toBe("failed")
    expect(sig()).toBe("thumbs_down")
    expect(toast.error).toHaveBeenCalledWith("Couldn't undo. Try again.")

    const undo2 = c.returnToFeed("a", "thumbs_down")
    await flush()
    calls[2].resolve(true)
    await flush()
    expect(sig()).toBeUndefined()
    calls[3].resolve(true)
    expect(await undo2).toBe("returned")
  })

  it("Return to feed removes feedback only for rated rows; skipped and dismissed rows go straight to the un-seen call", () => {
    expect((["thumbs_up", "thumbs_down", "skip", "dismissed"] as const).map(hasFeedbackRow)).toEqual([true, true, false, false])
  })

  it("Return to feed: the verdict went but the dismiss failed → Unrated (what the server holds); a retry as Unrated sends only the dismiss", async () => {
    const { c, calls, toast } = feedback()
    const first = c.returnToFeed("a", "thumbs_up")
    await flush()
    calls[0].resolve(true) // DELETE /api/feedback/a
    await flush()
    calls[1].resolve(false) // DELETE /api/dismiss/a
    expect(await first).toBe("unrated")
    expect(toast.error).toHaveBeenCalledWith("Couldn't undo. Try again.")
    const retry = c.returnToFeed("a", "skip")
    await flush()
    calls[2].resolve(true)
    expect(await retry).toBe("returned")
    expect(calls.map((x) => `${x.init?.method} ${x.url}`)).toEqual(["DELETE /api/feedback/a", "DELETE /api/dismiss/a", "DELETE /api/dismiss/a"])
  })

  it("Return to feed: a failed feedback DELETE changes nothing and sends no dismiss", async () => {
    const { c, calls } = feedback()
    const p = c.returnToFeed("a", "thumbs_down")
    await flush()
    calls[0].resolve(false)
    expect(await p).toBe("failed")
    await flush()
    expect(calls).toHaveLength(1)
    const q = c.returnToFeed("b", "dismissed")
    await flush()
    calls[1].resolve(false)
    expect(await q).toBe("failed")
  })

  it("Return to feed of a Dismissed row hits only /api/dismiss", async () => {
    const { c, calls } = feedback()
    const p = c.returnToFeed("x y", "dismissed")
    await flush()
    expect(calls.map((x) => `${x.init?.method} ${x.url}`)).toEqual(["DELETE /api/dismiss/x y"])
    calls[0].resolve(true)
    expect(await p).toBe("returned")
  })

  it("the DELETE URL names what the device showed and encodes the id; a save sends the id as JSON", () => {
    expect(buildFeedbackDeleteUrl("artist/with/slashes", "thumbs_up")).toBe("/api/feedback/artist%2Fwith%2Fslashes?signal=thumbs_up")
    expect(buildSaveFetchInit("a", true)).toEqual({ method: "DELETE", headers: { "Content-Type": "application/json" }, body: '{"artistId":"a"}' })
  })
})

describe("feedback: restore (feed undo)", () => {
  /** Resolve every call (in order, as each is sent) and return them as "METHOD url [signal]". */
  async function drain(calls: ReturnType<typeof controlledFetch>["calls"], ok = true) {
    for (let i = 0; i < 10; i++) {
      await flush()
      calls.forEach((c) => c.resolve(ok))
    }
    return calls.map((c) => `${c.init?.method} ${c.url}${c.init?.body && c.url === "/api/feedback" ? ` ${body(c.init).signal}` : ""}`)
  }

  it.each([
    ["thumbs_up", undefined, ["DELETE /api/feedback/a?signal=thumbs_up", "DELETE /api/dismiss/a"]],
    ["thumbs_down", undefined, ["DELETE /api/feedback/a?signal=thumbs_down", "DELETE /api/dismiss/a"]],
    ["skip", undefined, ["DELETE /api/dismiss/a"]],
    ["thumbs_down", "thumbs_up", ["POST /api/feedback thumbs_up"]],
    ["thumbs_up", "thumbs_down", ["POST /api/feedback thumbs_down"]],
    ["skip", "thumbs_up", ["POST /api/feedback thumbs_up"]],
    ["skip", "thumbs_down", ["POST /api/feedback thumbs_down"]],
    ["thumbs_up", "skip", ["DELETE /api/feedback/a?signal=thumbs_up"]],
    [undefined, "thumbs_up", ["POST /api/feedback thumbs_up"]],
    [undefined, "skip", ["POST /api/feedback skip"]],
    ["thumbs_down", "thumbs_down", []],
    [undefined, undefined, []],
  ] as const)("%s → %s sends %j and shows the previous verdict at once", async (current, previous, expected) => {
    const { c, calls, sig } = feedback()
    // What the user saw before the undone tap, then that tap.
    if (current) await seed({ c, calls }, ...(previous && previous !== current ? [previous] : []), current)
    const p = c.restore("a", previous)
    expect(sig()).toBe(previous)
    expect(await drain(calls)).toEqual(expected)
    expect(await p).toBe(true)
    expect(sig()).toBe(previous)
  })

  it("X, Z, L with slow responses: ends liked; the undo's two DELETEs stay together, ahead of the later tap", async () => {
    const { c, calls, sig } = feedback()
    c.setSignal("a", "thumbs_down")
    c.restore("a", undefined)
    expect(sig()).toBeUndefined()
    const last = c.setSignal("a", "thumbs_up")
    expect(sig()).toBe("thumbs_up")
    expect(await drain(calls)).toEqual(["POST /api/feedback thumbs_down", "DELETE /api/feedback/a?signal=thumbs_down", "DELETE /api/dismiss/a", "POST /api/feedback thumbs_up"])
    await last
    expect(sig()).toBe("thumbs_up")
  })

  it("a failed undo rolls back to the confirmed verdict and toasts", async () => {
    const { c, calls, sig, toast } = feedback()
    await seed({ c, calls }, "thumbs_down")
    const p = c.restore("a", undefined)
    expect(sig()).toBeUndefined()
    await drain(calls, false)
    expect(await p).toBe(false)
    expect(sig()).toBe("thumbs_down")
    expect(toast.error).toHaveBeenCalledWith("Couldn't undo. Try again.")
  })

  it("thumbs → undecided: once the feedback DELETE succeeded, a failed seen-clear still counts as undone (no rollback, no toast)", async () => {
    const { c, calls, sig, toast } = feedback()
    await seed({ c, calls }, "thumbs_up")
    const p = c.restore("a", undefined)
    await flush()
    calls[0].resolve(true) // DELETE /api/feedback/a
    await flush()
    calls[1].resolve(false) // DELETE /api/dismiss/a
    expect(await p).toBe(true)
    expect(sig()).toBeUndefined()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("a Like over an earlier Pass undoes to the Pass and does not clear seen", async () => {
    const { c, calls, sig } = feedback()
    c.setSignal("a", "thumbs_down")
    c.setSignal("a", "thumbs_up")
    const p = c.restore("a", "thumbs_down")
    expect(sig()).toBe("thumbs_down")
    expect((await drain(calls)).slice(2)).toEqual(["POST /api/feedback thumbs_down"])
    expect(await p).toBe(true)
  })

  it("Like, Dismiss, Like, Undo: the first Like was never removed, so the server is left holding it", async () => {
    const { c, calls, sig } = feedback()
    c.setSignal("a", "thumbs_up")
    c.setSignal("a", "skip") // POST skip leaves the feedback row alone
    c.setSignal("a", "thumbs_up")
    const p = c.restore("a", "skip")
    expect(sig()).toBe("skip")
    expect((await drain(calls)).slice(3)).toEqual([]) // no DELETE: that would soft-delete the first Like
    expect(await p).toBe(true)
  })

  it("Like (fails), Dismiss, Like, Undo: the server never held the first Like, so Undo deletes the second", async () => {
    const { c, calls } = feedback()
    c.setSignal("a", "thumbs_up") // still in flight when the Dismiss is tapped
    c.setSignal("a", "skip")
    c.setSignal("a", "thumbs_up")
    await flush()
    calls[0].resolve(false) // the first Like fails: no rollback, a request is pending
    c.restore("a", "skip")
    expect((await drain(calls)).slice(3)).toEqual(["DELETE /api/feedback/a?signal=thumbs_up"])
  })

  it("Pass, Dismiss, Like, Undo puts the Pass row back", async () => {
    const { c, calls } = feedback()
    c.setSignal("a", "thumbs_down")
    c.setSignal("a", "skip")
    c.setSignal("a", "thumbs_up")
    c.restore("a", "skip")
    expect((await drain(calls)).slice(3)).toEqual(["POST /api/feedback thumbs_down"])
  })

  it("Dismiss, Like, Undo (no verdict under the Dismiss) still deletes the Like", async () => {
    const { c, calls } = feedback()
    c.setSignal("a", "skip")
    c.setSignal("a", "thumbs_up")
    c.restore("a", "skip")
    expect((await drain(calls)).slice(2)).toEqual(["DELETE /api/feedback/a?signal=thumbs_up"])
  })

  it("saved artist: undo of a Like only removes the feedback, seen stays as the save left it", async () => {
    const { c, calls, sig } = feedback()
    c.toggleSave("a")
    c.setSignal("a", "thumbs_up")
    c.restore("a", undefined)
    expect(sig()).toBeUndefined()
    expect(await drain(calls)).toEqual(["POST /api/saves", "POST /api/feedback thumbs_up", "DELETE /api/feedback/a?signal=thumbs_up"])
  })

  it("un-liked artist (seen already stamped): undo of a later Like only removes the feedback", async () => {
    const { c, calls } = feedback()
    c.setSignal("a", "thumbs_up")
    c.setSignal("a", "thumbs_up") // un-like: DELETE feedback, seen stays
    await drain(calls)
    c.setSignal("a", "thumbs_down")
    c.restore("a", undefined)
    expect((await drain(calls)).slice(2)).toEqual(["POST /api/feedback thumbs_down", "DELETE /api/feedback/a?signal=thumbs_down"])
  })

  it("Like, un-like, Like, Undo before the un-like answers: only the feedback goes, seen was stamped by the first Like", async () => {
    const { c, calls } = feedback()
    c.setSignal("a", "thumbs_up")
    c.setSignal("a", "thumbs_up") // un-like, still in flight
    c.setSignal("a", "thumbs_up")
    c.restore("a", undefined)
    expect((await drain(calls)).slice(3)).toEqual(["DELETE /api/feedback/a?signal=thumbs_up"])
  })

  it("a refused feedback DELETE (409: another device changed the verdict) stops the Undo before it clears seen_at", async () => {
    const { c, calls, sig, toast } = feedback()
    await seed({ c, calls }, "thumbs_up")
    const p = c.restore("a", undefined)
    await flush()
    calls[0].resolve(false) // 409
    expect(await p).toBe(false)
    await flush()
    expect(calls.map((x) => x.url)).toEqual(["/api/feedback/a?signal=thumbs_up"]) // no DELETE /api/dismiss
    expect(sig()).toBe("thumbs_up")
    expect(toast.error).toHaveBeenCalledWith("Couldn't undo. Try again.")
  })

  it("a failed un-like does not count as seen-before; neither does a card whose dismissal was undone", async () => {
    const { c, calls } = feedback()
    c.toggleSave("a") // answered by the seed below
    await seed({ c, calls }, "skip")
    c.restore("a", undefined) // DELETE dismiss clears seen
    await drain(calls)
    c.setSignal("a", "thumbs_up")
    c.setSignal("a", "thumbs_up") // un-like, fails below
    await flush()
    calls[1].resolve(true)
    await flush()
    calls[2].resolve(false)
    await flush()
    c.restore("a", undefined)
    expect((await drain(calls)).slice(3)).toEqual(["DELETE /api/feedback/a?signal=thumbs_up", "DELETE /api/dismiss/a"])
  })

  it("skip → thumbs with the Like's row still under the Dismiss: one POST, never DELETE dismiss (it would clear seen_at)", async () => {
    const { c, calls, sig, toast } = feedback()
    await seed({ c, calls }, "thumbs_up", "skip")
    const p = c.restore("a", "thumbs_up")
    await flush()
    expect(calls.map((x) => `${x.init?.method} ${x.url}`)).toEqual(["POST /api/feedback"])
    calls[0].resolve(true)
    expect(await p).toBe(true)
    expect(sig()).toBe("thumbs_up")
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("skip → thumbs: a failed POST rolls back to skip and toasts; the server still holds the Dismiss", async () => {
    const { c, calls, sig, toast } = feedback()
    await seed({ c, calls }, "skip")
    const p = c.restore("a", "thumbs_up")
    await flush()
    calls[0].resolve(false)
    expect(await p).toBe(false)
    expect(sig()).toBe("skip")
    expect(calls).toHaveLength(1)
    expect(toast.error).toHaveBeenCalledWith("Couldn't undo. Try again.")
  })

  it("undo after a failed (rolled back) decision sends nothing", async () => {
    const { c, calls, sig } = feedback()
    const t = c.setSignal("a", "thumbs_up")
    await flush()
    calls[0].resolve(false)
    await t
    expect(sig()).toBeUndefined()
    expect(await c.restore("a", undefined)).toBe(true)
    await flush()
    expect(calls).toHaveLength(1)
  })
})

describe("feedback: interleavings (sweep 4)", () => {
  it("Like in flight, Undo, then the Like fails: the server is already undecided, so the Undo sends nothing and does not toast", async () => {
    const { c, calls, sig, toast } = feedback()
    c.setSignal("a", "thumbs_up")
    const undo = c.restore("a", undefined)
    await flush()
    calls[0].resolve(false)
    expect(await undo).toBe(true)
    await flush()
    expect(calls).toHaveLength(1)
    expect(sig()).toBeUndefined()
    expect(toast.error.mock.calls).toEqual([["Couldn't save feedback. Try again."]])
  })

  it("a Dismiss that failed with a Like queued behind it: Undo of the Like POSTs the skip the server never got", async () => {
    const { c, calls, sig } = feedback()
    await seed({ c, calls }, "thumbs_up")
    c.setSignal("a", "skip")
    c.setSignal("a", "thumbs_up") // the screen showed the Dismiss: this is a Like, not an un-like
    await flush()
    calls[0].resolve(false) // POST skip
    await flush()
    calls[1].resolve(true) // POST thumbs_up
    await flush()
    const p = c.restore("a", "skip")
    await flush()
    expect(calls.slice(2).map((x) => `${x.init?.method} ${x.url} ${body(x.init).signal}`)).toEqual(["POST /api/feedback skip"])
    calls[2].resolve(true)
    expect(await p).toBe(true)
    expect(sig()).toBe("skip")
  })

  it("a real 409 (another device passed) shows the server's verdict, toasts once and sends nothing more", async () => {
    const { c, calls, sig, toast } = feedback()
    await seed({ c, calls }, "thumbs_up")
    const p = c.restore("a", undefined)
    await flush()
    calls[0].reply(409, { error: "changed", signal: "thumbs_down" })
    expect(await p).toBe(false)
    await flush()
    expect(calls).toHaveLength(1) // no DELETE dismiss, no retry
    expect(sig()).toBe("thumbs_down")
    expect(c.verdicts.confirmed("a")).toBe("thumbs_down")
    expect(toast.error.mock.calls).toEqual([["Changed on another device. Showing the latest."]]) // not "Try again"
    // The next tap is judged against the verdict the server holds: a Pass again is no un-like.
    c.setSignal("a", "thumbs_up")
    await flush()
    expect(calls[1].init?.method).toBe("POST")
  })

  it("an un-like refused because another device passed: the same toast, not a failed save", async () => {
    const { c, calls, sig, toast } = feedback()
    await seed({ c, calls }, "thumbs_up")
    const p = c.setSignal("a", "thumbs_up")
    await flush()
    calls[0].reply(409, { error: "changed", signal: "thumbs_down" })
    expect(await p).toBe(false)
    expect(sig()).toBe("thumbs_down")
    expect(toast.error.mock.calls).toEqual([["Changed on another device. Showing the latest."]])
  })

  it("a 409 because another device already removed the verdict: the un-like has succeeded, no toast", async () => {
    const { c, calls, sig, toast } = feedback()
    await seed({ c, calls }, "thumbs_up")
    const p = c.setSignal("a", "thumbs_up") // un-like
    await flush()
    calls[0].reply(409, { error: "changed", signal: null })
    expect(await p).toBe(true)
    expect(sig()).toBeUndefined()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("Undo waits for a save still in flight: a save that succeeds keeps seen_at, one that fails does not", async () => {
    for (const saved of [true, false]) {
      const { c, calls } = feedback()
      await seed({ c, calls }, "thumbs_up")
      c.toggleSave("a")
      c.restore("a", undefined)
      await flush()
      expect(calls.map((x) => x.url)).toEqual(["/api/saves"]) // the Undo is not decided yet
      calls[0].resolve(saved)
      for (let i = 0; i < 4; i++) { await flush(); calls.slice(1).forEach((x) => x.resolve(true)) }
      expect(calls.slice(1).map((x) => x.url)).toEqual(saved ? ["/api/feedback/a?signal=thumbs_up"] : ["/api/feedback/a?signal=thumbs_up", "/api/dismiss/a"])
    }
  })
  it("a save tapped while an Undo runs is sent after it: the Undo's DELETE dismiss can't clear the save's seen_at", async () => {
    const f = feedback()
    await seed(f, "thumbs_up")
    const undone = f.c.restore("a", undefined)
    await flush() // DELETE feedback sent; the plan has a DELETE dismiss next (nothing else stamped seen_at)
    const saved = f.c.toggleSave("a")
    expect(f.c.saved.get("a")).toBe(true) // the heart fills at once
    for (let i = 0; i < 4; i++) { await flush(); f.calls.forEach((x) => x.resolve(true)) }
    expect(await undone).toBe(true)
    expect(await saved).toBe(true)
    expect(f.calls.map((x) => `${x.init?.method} ${x.url}`)).toEqual(["DELETE /api/feedback/a?signal=thumbs_up", "DELETE /api/dismiss/a", "POST /api/saves"])
  })
})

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
})

describe("saves", () => {
  function saves(initial: string[] = []) {
    const f = controlledFetch()
    const toast = { error: vi.fn() }
    const c = createArtistSignals({ fetchImpl: f.fetchImpl, toast, initialSavedIds: initial })
    return { ...f, toast, c, saved: (id = "a") => c.saved.get(id) === true }
  }

  it("save/unsave both fail → back to unsaved, both toasts", async () => {
    const { c, calls, saved, toast } = saves()
    c.toggleSave("a")
    const t2 = c.toggleSave("a")
    expect(saved()).toBe(false)
    await flush()
    expect(calls[0].init?.method).toBe("POST")
    calls[0].resolve(false)
    await flush()
    expect(calls[1].init?.method).toBe("DELETE")
    calls[1].resolve(false)
    await t2
    expect(saved()).toBe(false)
    expect(toast.error.mock.calls.map((x) => x[0])).toEqual(["Couldn't save. Try again.", "Couldn't unsave. Try again."])
  })

  it("custom copy replaces the defaults per half (History's verdict copy, a page's unsave copy)", async () => {
    const f = controlledFetch()
    const toast = { error: vi.fn() }
    const c = createArtistSignals({ fetchImpl: f.fetchImpl, toast, initialSavedIds: ["a"], messages: { feedback: { saveFailed: "V" }, saves: { unsaveFailed: "U" } } })
    const v = c.setSignal("a", "thumbs_down")
    const u = c.toggleSave("a")
    await flush()
    f.calls.forEach((x) => x.resolve(false))
    await Promise.all([v, u])
    expect(toast.error.mock.calls.map((x) => x[0]).sort()).toEqual(["U", "V"])
  })

  it("unsave of an initially-saved artist rolls back on failure", async () => {
    const { c, calls, saved } = saves(["a"])
    const t = c.toggleSave("a")
    expect(saved()).toBe(false)
    await flush()
    calls[0].resolve(false)
    await t
    expect(saved()).toBe(true)
  })
})

describe("feedback: random taps, answers, failures and Undo against a fake server", () => {
  type Thumb = "thumbs_up" | "thumbs_down"
  /**
   * The server's rows for artist "a", changed only by requests it answers ok (as rpc_*_v2 do). `saved`: a save that
   * landed and was not taken back; `dismissFailed`: a DELETE dismiss failed (the best-effort one may leave seen_at);
   * `unsaw`: a DELETE dismiss sent after the save landed cleared its seen_at (an Undo of a Dismiss can clear skip_at
   * only with seen_at).
   */
  function fakeServer() {
    const db: { row?: Thumb; skip: boolean; seen: boolean; saved: boolean; dismissFailed: boolean; unsaw: boolean } = { skip: false, seen: false, saved: false, dismissFailed: false, unsaw: false }
    /** Requests not answered yet, saves apart from feedback: each queue answers in order, the two in any order. */
    type Waiting = { sent: number; answer: (fail: boolean) => void }
    const pending: { saves: Waiting[]; feedback: Waiting[] } = { saves: [], feedback: [] }
    let sent = 0
    let refusals = 0
    const fetchImpl = ((url: string, init?: RequestInit) =>
      new Promise<Response>((res) => {
        const method = init?.method
        const knewSave = db.saved
        ;(url === "/api/saves" ? pending.saves : pending.feedback).push({ sent: sent++, answer: (fail) => {
          const answer = (status: number, json: unknown = {}) => res({ ok: status < 300, status, json: async () => json } as Response)
          if (fail) {
            if (url.startsWith("/api/dismiss/")) db.dismissFailed = true
            return answer(500)
          }
          if (url === "/api/saves") {
            db.saved = method === "POST"
            if (method === "POST") {
              db.seen = true // an unsave leaves seen_at
              db.unsaw = false
            }
            return answer(200)
          }
          if (method === "POST") {
            const { signal } = body(init)
            if (signal === "skip") db.skip = true
            else db.row = signal
            db.seen = true
            return answer(200)
          }
          if (url.startsWith("/api/dismiss/")) return (db.skip = false), (db.seen = false), (db.unsaw ||= knewSave), answer(204)
          const shown = new URL(url, "http://x").searchParams.get("signal")
          if (shown !== null && db.row !== shown) return refusals++, answer(409, { error: "changed", signal: db.row ?? null })
          db.row = undefined
          return answer(204)
        } })
      })) as unknown as typeof fetch
    const waiting = () => pending.saves.length + pending.feedback.length
    return { db, pending, waiting, fetchImpl, refusals: () => refusals }
  }
  type Db = ReturnType<typeof fakeServer>["db"]
  /**
   * What the visible verdict says the server holds, seen_at included: a rated card is out of the Feed, and so is a
   * saved one; an undecided one is back in it unless a save or an un-like stamped seen_at (or the best-effort DELETE
   * dismiss that clears it failed).
   */
  const agrees = (v: Signal | undefined, db: Db, unliked: boolean) =>
    (v === undefined ? !db.row && !db.skip : v === "skip" ? db.skip : db.row === v) &&
    (v !== undefined ? db.seen : db.saved ? db.seen || db.unsaw : unliked || db.dismissFailed || !db.seen)
  function rng(seed: number) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }

  const settle = () => new Promise((r) => setImmediate(r))

  it.each([
    ["in order", false],
    ["saves and feedback answered out of order", true],
  ])("the server always ends where the last visible verdict says (%s); no request is refused; one toast per failure at most", async (_name, shuffled) => {
    for (let seed = 1; seed <= 400; seed++) {
      const random = rng(seed)
      const pick = <T,>(xs: readonly T[]) => xs[Math.floor(random() * xs.length)]
      const server = fakeServer()
      const toast = { error: vi.fn() }
      const c = createArtistSignals({ fetchImpl: server.fetchImpl, toast })
      const log: string[] = []
      let undo: { previous: Signal | undefined } | null = null
      let failures = 0
      let unliked = false
      const answer = () => {
        const { saves: s, feedback: f } = server.pending
        // In order: the one sent first. Out of order: either queue's next.
        const from = !f.length || (s.length && (shuffled ? random() < 0.5 : s[0].sent < f[0].sent)) ? s : f
        const fail = random() < 0.3
        if (fail) failures++
        log.push(`${from === s ? "save " : ""}${fail ? "fail" : "ok"}`)
        from.shift()!.answer(fail)
      }
      for (let step = 0; step < 14; step++) {
        const r = random()
        if (r < 0.4) {
          const s = pick(["thumbs_up", "thumbs_down", "skip"] as const)
          undo = { previous: c.verdicts.get("a") }
          if (s === "thumbs_up" && c.verdicts.get("a") === "thumbs_up") unliked = true
          log.push(s)
          void c.setSignal("a", s)
        } else if (r < 0.5 && undo) {
          log.push(`undo→${undo.previous}`)
          void c.restore("a", undo.previous)
          undo = null
        } else if (r < 0.55 && c.saved.get("a") !== true) {
          log.push("save")
          void c.toggleSave("a")
        } else if (server.waiting()) answer()
        await settle()
      }
      for (let i = 0; i < 40 && (server.waiting() || i < 3); i++) {
        if (server.waiting()) answer()
        await settle()
      }
      const where = `seed ${seed}: ${log.join(" ")} → shows ${c.verdicts.get("a")}, server ${JSON.stringify(server.db)}`
      expect(server.waiting(), where).toBe(0)
      expect(agrees(c.verdicts.get("a"), server.db, unliked), where).toBe(true)
      expect(c.verdicts.confirmed("a"), where).toBe(c.verdicts.get("a"))
      expect(server.refusals(), where).toBe(0)
      expect(toast.error.mock.calls.length, where).toBeLessThanOrEqual(failures)
    }
  })
})
