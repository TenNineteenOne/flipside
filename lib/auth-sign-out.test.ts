import { describe, expect, it } from "vitest"
import { SIGNED_OUT_COOKIE, clearsSession, signedOutCookie, signedOutSince } from "./auth-sign-out"

describe("sign-out marker (#272)", () => {
  it("a session started before the last sign-out no longer counts; a later one does", () => {
    expect(signedOutSince(1_000, "2000")).toBe(true)
    expect(signedOutSince(3_000, "2000")).toBe(false)
    expect(signedOutSince(undefined, "2000")).toBe(true)
  })
  it("no marker, or a broken one, changes nothing", () => {
    for (const marker of [undefined, "", "abc", "0"]) expect(signedOutSince(1_000, marker)).toBe(false)
  })
  it("the cookie is server-only, lasts as long as a session, and is Secure over https only", () => {
    expect(signedOutCookie("https://x/", 42)).toBe(`${SIGNED_OUT_COOKIE}=42; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax`)
    expect(signedOutCookie("http://192.168.1.5:3000/", 42)).not.toContain("Secure")
  })
  it("only a sign-out that cleared the session counts", () => {
    const res = (...cookies: string[]) => new Response(null, { headers: cookies.map((c) => ["set-cookie", c] as [string, string]) })
    expect(clearsSession(res("__Secure-authjs.session-token=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly"))).toBe(true)
    expect(clearsSession(res("authjs.session-token=x; Path=/; Max-Age=0"))).toBe(true)
    expect(clearsSession(res("authjs.csrf-token=abc; Path=/"))).toBe(false)
    expect(clearsSession(res())).toBe(false)
  })
})
