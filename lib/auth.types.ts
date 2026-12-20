import { DefaultSession } from "next-auth"

declare module "next-auth" {
  interface Session {
    user: {
      id: string
    } & DefaultSession["user"]
  }
}

declare module "@auth/core/jwt" {
  interface JWT {
    /** When this session signed in (ms); older than the sign-out marker means signed out (#272). */
    signedInAt?: number
  }
}
