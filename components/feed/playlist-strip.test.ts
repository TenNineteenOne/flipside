import { describe, it, expect, vi } from "vitest"
import { pressMake } from "./playlist-strip"

describe("pressMake (#237 item 4)", () => {
  it("turns Thursday updates on after the first playlist is made", async () => {
    const setWeekly = vi.fn()
    await pressMake({ url: null, weekly: false, setWeekly, onSend: async () => true })
    expect(setWeekly).toHaveBeenCalledWith(true)
  })
  it("leaves it off when making the playlist fails", async () => {
    const setWeekly = vi.fn()
    await pressMake({ url: null, weekly: false, setWeekly, onSend: async () => false })
    expect(setWeekly).not.toHaveBeenCalled()
  })
  it("an update of an existing playlist, or an already-on switch, is left alone", async () => {
    const setWeekly = vi.fn()
    await pressMake({ url: "u", weekly: false, setWeekly, onSend: async () => true })
    await pressMake({ url: null, weekly: true, setWeekly, onSend: async () => true })
    expect(setWeekly).not.toHaveBeenCalled()
  })
})
