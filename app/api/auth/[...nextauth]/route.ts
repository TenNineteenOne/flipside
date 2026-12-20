import type { NextRequest } from "next/server"
import { handlers } from "@/lib/auth"
import { clearsSession, signedOutCookie } from "@/lib/auth-sign-out"

export const { GET } = handlers

export async function POST(req: NextRequest): Promise<Response> {
  const res = await handlers.POST(req)
  // Only a sign-out that went through: otherwise any site could sign people out with a form post.
  if (!req.nextUrl.pathname.endsWith("/signout") || !clearsSession(res)) return res
  // A copy: some Auth.js answers (redirects) have headers that can't be changed.
  const out = new Response(res.body, res)
  out.headers.append("set-cookie", signedOutCookie(req.url))
  return out
}
