import { afterEach, describe, expect, it, vi } from "vitest"
import { spotifyApi } from "./owner"

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

const limited = (retryAfter: string) => new Response("", { status: 429, headers: { "retry-after": retryAfter } })

describe("spotifyApi", () => {
  it("waits out a short rate limit, but not past `until`: a wait that would end after it is a busy error at once (#349)", async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn(async () => limited("5"))
    vi.stubGlobal("fetch", fetchMock)
    const t0 = Date.now()
    await expect(spotifyApi("t", "GET", "/x", undefined, t0 + 3_000)).rejects.toMatchObject({ kind: "busy" })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(Date.now() - t0).toBe(0)
  })

  it("without `until` it still retries after the wait", async () => {
    vi.useFakeTimers()
    const answers = [limited("2"), new Response("{}", { status: 200 })]
    vi.stubGlobal("fetch", vi.fn(async () => answers.shift()!))
    const done = spotifyApi("t", "GET", "/x")
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(done).resolves.toEqual({})
  })

  it("limits one request's own timeout to what is left until `until`", async () => {
    const spy = vi.spyOn(AbortSignal, "timeout")
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })))
    await spotifyApi("t", "GET", "/x", undefined, Date.now() + 2_000)
    expect(spy.mock.calls[0][0]).toBeLessThanOrEqual(2_000)
    spy.mockRestore()
  })
})
