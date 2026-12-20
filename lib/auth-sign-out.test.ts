import { describe, expect, it } from "vitest"
import { SIGNED_OUT_COOKIE, signedOutCookie, signedOutSince } from "./auth-sign-out"

describe("sign-out marker (#272)", () => {
  it("a session started before the last sign-out no longer counts; a later one does", () => {
    expect(signedOutSince(1_000, "2000")).toBe(true)
    expect(signedOutSince(3_000, "2000")).toBe(false)
    expect(signedOutSince(undefined, "2000")).toBe(true)
  })
  it("no marker, or a broken one, changes nothing", () => {
    for (const marker of [undefined, "", "abc", "0"]) expect(signedOutSince(1_000, marker)).toBe(false)
  })
  it("the cookie is server-only and lasts as long as a session", () => {
    expect(signedOutCookie(42)).toBe(`${SIGNED_OUT_COOKIE}=42; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax`)
  })
})
