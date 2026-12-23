import { describe, it, expect, vi } from "vitest"
import { pressMake } from "./playlist-strip"

const fixed = (on: boolean) => () => ({ on, changes: 0 })

describe("pressMake (#237 item 4)", () => {
  it("turns Thursday updates on after the first playlist is made", async () => {
    const setWeekly = vi.fn()
    await pressMake({ url: null, weekly: fixed(false), setWeekly, onSend: async () => true })
    expect(setWeekly).toHaveBeenCalledWith(true)
  })
  it("leaves it off when making the playlist fails", async () => {
    const setWeekly = vi.fn()
    await pressMake({ url: null, weekly: fixed(false), setWeekly, onSend: async () => false })
    expect(setWeekly).not.toHaveBeenCalled()
  })
  it("an update of an existing playlist, or an already-on switch, is left alone", async () => {
    const setWeekly = vi.fn()
    await pressMake({ url: "u", weekly: fixed(false), setWeekly, onSend: async () => true })
    await pressMake({ url: null, weekly: fixed(true), setWeekly, onSend: async () => true })
    expect(setWeekly).not.toHaveBeenCalled()
  })
  it("reads the switch when the Make succeeds: turned on, or on and off again, during the send, it is left alone", async () => {
    const setWeekly = vi.fn()
    let now = { on: false, changes: 0 }
    const during = (next: typeof now) => async () => { now = next; return true }
    await pressMake({ url: null, weekly: () => now, setWeekly, onSend: during({ on: true, changes: 1 }) })
    now = { on: false, changes: 0 }
    await pressMake({ url: null, weekly: () => now, setWeekly, onSend: during({ on: false, changes: 2 }) })
    expect(setWeekly).not.toHaveBeenCalled()
  })
})
