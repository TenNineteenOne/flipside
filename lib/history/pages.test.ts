import { afterEach, describe, expect, it, vi } from "vitest"
import { PAGE_SIZE, knownArtistPages } from "./pages"

/** Full pages whose last artist has `last` plays. */
const list = (...last: number[]) => last.map((n) => Array.from({ length: PAGE_SIZE }, () => n))
const self = (n: number) => n
afterEach(() => vi.restoreAllMocks())

describe("knownArtistPages", () => {
  it("reads on while the last artist of a full page still counts as known", async () => {
    const pages = list(15, 6, 5, 3)
    const read = vi.fn(async (n: number) => pages[n])
    expect(await knownArtistPages(read, self)).toHaveLength(3 * PAGE_SIZE)
    expect(read).toHaveBeenCalledTimes(3)
  })
  it("stops at a short page, and never reads past 20", async () => {
    const short = vi.fn(async () => [90, 80])
    expect(await knownArtistPages(short, self)).toEqual([90, 80])
    expect(short).toHaveBeenCalledOnce()
    const endless = vi.fn(async () => list(50)[0])
    await knownArtistPages(endless, self)
    expect(endless).toHaveBeenCalledTimes(20)
  })
  it("a failed first page fails the pull; a later one is tried twice, then keeps what loaded", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    await expect(knownArtistPages(async () => { throw new Error("down") }, self)).rejects.toThrow("down")
    const read = vi.fn(async (n: number) => { if (n > 0) throw new Error("down"); return list(50)[0] })
    expect(await knownArtistPages(read, self)).toHaveLength(PAGE_SIZE)
    expect(read).toHaveBeenCalledTimes(3)
  })
  it("starts no page after 15 seconds", async () => {
    let now = 0
    vi.spyOn(Date, "now").mockImplementation(() => now)
    const read = vi.fn(async () => { now += 8_000; return list(50)[0] })
    await knownArtistPages(read, self)
    expect(read).toHaveBeenCalledTimes(2)
  })
})
