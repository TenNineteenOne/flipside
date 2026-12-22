import { describe, it, expect, vi } from "vitest"
import { postPlaylistSend } from "./playlist-send"

const answer = (status: number, body: object) => vi.fn(async () => ({ status, ok: status >= 200 && status < 300, json: async () => body }) as Response) as unknown as typeof fetch

function send(fetchImpl: typeof fetch) {
  const deps = { fetchImpl, toast: { error: vi.fn() }, signIn: vi.fn() }
  const refused = vi.fn()
  return { deps, refused, run: () => postPlaylistSend(deps, refused) }
}

describe("postPlaylistSend", () => {
  it("resolves to the answer when the playlist was made", async () => {
    const s = send(answer(200, { playlistUrl: "u", trackCount: 3 }))
    expect(await s.run()).toEqual({ playlistUrl: "u", trackCount: 3 })
    expect(s.deps.toast.error).not.toHaveBeenCalled()
  })

  it("a refused answer toasts its error and hands its body over (updatesLeft)", async () => {
    const s = send(answer(429, { error: "No updates left today", updatesLeft: 0 }))
    expect(await s.run()).toBeNull()
    expect(s.refused).toHaveBeenCalledWith({ error: "No updates left today", updatesLeft: 0 })
    expect(s.deps.toast.error).toHaveBeenCalledWith("No updates left today")
  })

  it("a network failure toasts the generic error", async () => {
    const s = send(vi.fn(async () => { throw new TypeError("offline") }) as unknown as typeof fetch)
    expect(await s.run()).toBeNull()
    expect(s.deps.toast.error).toHaveBeenCalledWith("Couldn't update your playlist. Try again.")
  })

  it("a 401 (session gone) signs in, with no raw \"Unauthorized\" toast", async () => {
    const s = send(answer(401, { error: "Unauthorized" }))
    expect(await s.run()).toBeNull()
    expect(s.deps.signIn).toHaveBeenCalledTimes(1)
    expect(s.deps.toast.error).not.toHaveBeenCalled()
    expect(s.refused).not.toHaveBeenCalled()
  })
})
