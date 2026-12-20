import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("@/lib/supabase/server", () => ({ createServiceClient: () => ({}) }))
vi.mock("@/lib/auth", () => ({ safeAuth: vi.fn(async () => ({ user: { id: "u1" } })) }))
const h = vi.hoisted(() => ({ url: vi.fn() }))
vi.mock("@/lib/music-provider/deezer", () => ({ fetchDeezerPreviewUrl: h.url }))
import { GET } from "./route"

const call = (id: string) => GET(new Request(`https://flipside.test/api/preview/deezer/${id}`), { params: Promise.resolve({ id }) })

describe("GET /api/preview/deezer/[id]", () => {
  beforeEach(() => h.url.mockReset())

  it("rejects non-digit ids with 400 and never calls Deezer", async () => {
    for (const id of ["abc", "12a", "1/../2", ""]) expect((await call(id)).status).toBe(400)
    expect(h.url).not.toHaveBeenCalled()
  })

  it("does not redirect to a non-dzcdn or non-https host", async () => {
    h.url.mockResolvedValueOnce("https://evil.example.com/a.mp3")
    expect((await call("201")).status).toBe(404)
    h.url.mockResolvedValueOnce("http://cdns-preview-a.dzcdn.net/a.mp3")
    expect((await call("202")).status).toBe(404)
    h.url.mockResolvedValueOnce("https://dzcdn.net.evil.com/a.mp3")
    expect((await call("203")).status).toBe(404)
  })

  it("missing preview is 404", async () => {
    h.url.mockResolvedValueOnce(null)
    expect((await call("204")).status).toBe(404)
  })

  it("302s to a dzcdn link with a private 10 min cache, and reuses it", async () => {
    h.url.mockResolvedValue("https://cdns-preview-a.dzcdn.net/stream/a.mp3")
    const res = await call("301")
    expect(res.status).toBe(302)
    expect(res.headers.get("Location")).toBe("https://cdns-preview-a.dzcdn.net/stream/a.mp3")
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=600")
    await call("301")
    expect(h.url).toHaveBeenCalledTimes(1)
  })

  it("caches until the token's exp minus 60 s and never past it", async () => {
    const exp = Math.floor(Date.now() / 1000) + 300
    h.url.mockResolvedValue(`https://cdns-preview-a.dzcdn.net/s/a.mp3?hdnea=exp=${exp}~acl=/s/*~hmac=x`)
    const res = await call("401")
    const age = Number(/max-age=(\d+)/.exec(res.headers.get("Cache-Control")!)![1])
    expect(age).toBeGreaterThan(230)
    expect(age).toBeLessThanOrEqual(240)
  })

  it("an almost-expired token is not cached and sends no-store", async () => {
    const exp = Math.floor(Date.now() / 1000) + 50
    h.url.mockResolvedValue(`https://cdns-preview-a.dzcdn.net/s/a.mp3?hdnea=exp=${exp}~hmac=x`)
    const res = await call("402")
    expect(res.headers.get("Cache-Control")).toBe("no-store")
    await call("402")
    expect(h.url).toHaveBeenCalledTimes(2)
  })
})
