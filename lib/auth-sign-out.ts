/**
 * Sign-out that a late answer can't undo (#272). Every signed-in request sends the session cookie
 * again, so an answer that arrives after sign-out puts it back. Sign-out also leaves this marker,
 * and a session started before it no longer counts.
 */
export const SIGNED_OUT_COOKIE = "flipside-signed-out"
/** As long as a session lasts (Auth.js default), so a copy can't outlive its marker. */
const MAX_AGE_S = 30 * 86_400

/** `Secure` only over https, like Auth.js's own cookies: plain-http testing on a phone would drop it. */
export function signedOutCookie(url: string, now = Date.now()): string {
  const secure = new URL(url).protocol === "https:" ? "; Secure" : ""
  return `${SIGNED_OUT_COOKIE}=${now}; Path=/; Max-Age=${MAX_AGE_S}; HttpOnly${secure}; SameSite=Lax`
}

/** The answer really ended the session (a failed CSRF check doesn't clear the cookie). */
export function clearsSession(res: Response): boolean {
  return res.headers.getSetCookie().some((c) => /session-token=;|session-token=[^;]*;[^]*(Max-Age=0|Expires=Thu, 01 Jan 1970)/i.test(c))
}

/** Sessions from before `signedInAt` existed count as started at 0. */
export function signedOutSince(signedInAt: unknown, marker: string | undefined): boolean {
  const out = Number(marker)
  return Number.isFinite(out) && out > 0 && (typeof signedInAt === "number" ? signedInAt : 0) < out
}
