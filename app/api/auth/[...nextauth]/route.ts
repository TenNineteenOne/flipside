import type { NextRequest } from "next/server"
import { handlers } from "@/lib/auth"
import { signedOutCookie } from "@/lib/auth-sign-out"

export const { GET } = handlers

export async function POST(req: NextRequest): Promise<Response> {
  const res = await handlers.POST(req)
  if (req.nextUrl.pathname.endsWith("/signout")) res.headers.append("set-cookie", signedOutCookie())
  return res
}
