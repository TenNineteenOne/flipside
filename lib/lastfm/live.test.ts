/** The one live Last.fm call, through its interface with a fake fetch and gate: no network. */
import { describe, expect, it, vi } from "vitest"
import { createLive, LastfmCallError } from "./live"

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const url = (key: string) => `https://x/?api_key=${key}`

function live(...responses: Response[]) {
  const fetched: string[] = []
  let gated = 0
  let counted = 0
  const l = createLive({
    apiKey: () => "k",
    fetch: (async (input: RequestInfo | URL) => { fetched.push(String(input)); return responses.shift()! }) as typeof fetch,
    limiter: { run: <T,>(f: () => Promise<T>) => { gated++; return f() } },
  })
  const call = () => l.call("m.x", url, 1000, () => counted++)
  return { call, fetched, stats: () => ({ gated, counted }) }
}

describe("createLive", () => {
  it("a missing key throws before the gate, the counter or a request", async () => {
    const fetch = vi.fn()
    const count = vi.fn()
    const l = createLive({ apiKey: () => undefined, fetch, limiter: { run: vi.fn() } })
    expect(l.hasKey()).toBe(false)
    await expect(l.call("m.x", url, 1000, count)).rejects.toThrow("Last.fm API key is not configured")
    expect(fetch).not.toHaveBeenCalled()
    expect(count).not.toHaveBeenCalled()
  })

  it("resolves a readable 2xx body; gated and counted once, with the key in the URL", async () => {
    const t = live(json({ ok: 1 }))
    expect(await t.call()).toEqual({ ok: 1 })
    expect(t.fetched).toEqual(["https://x/?api_key=k"])
    expect(t.stats()).toEqual({ gated: 1, counted: 1 })
  })

  it("an error code wins over the HTTP status and is carried with Last.fm's message", async () => {
    for (const status of [200, 404]) {
      const err = await live(json({ error: 6, message: "not found" }, status)).call().catch((e) => e)
      expect(err).toBeInstanceOf(LastfmCallError)
      expect(err).toMatchObject({ status, code: 6, detail: "not found" })
      expect(err.message).toBe("lastfm m.x error 6 not found")
    }
  })

  it("a non-2xx without a code and an unreadable 200 both throw", async () => {
    await expect(live(new Response("<html>", { status: 502 })).call()).rejects.toMatchObject({ status: 502, code: undefined, message: "lastfm m.x HTTP 502" })
    await expect(live(new Response("<html>", { status: 200 })).call()).rejects.toThrow("unreadable body")
  })

  it("warns about a refused key once per process; a hidden user's 403 (17) is not a refusal", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    await live(json({ error: 17 }, 403)).call().catch(() => {})
    expect(spy).not.toHaveBeenCalled()
    await live(json({ error: 10, message: "Invalid API key" }, 403)).call().catch(() => {})
    await live(json({ error: 10 }, 403)).call().catch(() => {})
    expect(spy).toHaveBeenCalledExactlyOnceWith('[lfm] refused status=403 error=10 message="Invalid API key"')
    spy.mockRestore()
  })
})
