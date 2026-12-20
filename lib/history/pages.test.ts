import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PAGE_SIZE, knownArtistPages } from "./pages"

/** A full page whose artists all have `n` plays. */
const full = (n: number) => Array.from({ length: PAGE_SIZE }, () => n)
const self = (n: number) => n
beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}))
afterEach(() => vi.restoreAllMocks())

describe("knownArtistPages", () => {
  it("reads on, four pages at a time, while every page ends above 5 plays", async () => {
    const read = vi.fn(async (n: number) => full(n < 6 ? 20 : 5))
    expect((await knownArtistPages(read, self)).filter((n) => n > 5)).toHaveLength(6 * PAGE_SIZE)
    expect(read.mock.calls.map(([n]) => n)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
  })
  it("one page is enough when it is short or ends at 5 plays", async () => {
    for (const only of [[90, 80], full(5)]) {
      const read = vi.fn(async () => only)
      expect(await knownArtistPages(read, self)).toEqual(only)
      expect(read).toHaveBeenCalledOnce()
    }
  })
  it("never reads past 21 pages", async () => {
    const read = vi.fn(async () => full(50))
    await knownArtistPages(read, self)
    expect(read).toHaveBeenCalledTimes(21)
  })
  it("a failed first page fails the pull; a later one ends the list and keeps the rest", async () => {
    await expect(knownArtistPages(async () => { throw new Error("down") }, self)).rejects.toThrow("down")
    const read = vi.fn(async (n: number) => { if (n === 2) throw new Error("down"); return full(50) })
    expect(await knownArtistPages(read, self)).toHaveLength(4 * PAGE_SIZE)
    expect(read).toHaveBeenCalledTimes(5)
  })
  it("starts no batch after 4 seconds", async () => {
    let now = 0
    vi.spyOn(Date, "now").mockImplementation(() => now)
    const read = vi.fn(async () => { now += 5_000; return full(50) })
    await knownArtistPages(read, self)
    expect(read).toHaveBeenCalledOnce()
  })
})
