/** Deleting an account on the real schema: the user row and everything under it go, a failed delete keeps the session. */
import { afterEach, expect, it, vi } from "vitest"
import { admin, call, cleanup, kit, newUser, seedRows } from "@/lib/feed-queue/check-kit"
import { DELETE } from "./route"

const signOut = vi.fn(async (_opts: unknown) => ({}))
// check-setup's @/lib/auth has no signOut.
vi.mock("@/lib/auth", async () => ({ safeAuth: async () => (await import("@/lib/feed-queue/check-kit")).kit.session(), signOut: (o: unknown) => signOut(o) }))

afterEach(async () => {
  signOut.mockClear()
  await cleanup()
})

it("deletes the user and their rows, clears the session without redirecting, and answers 200 JSON", async () => {
  const u = await newUser()
  await seedRows(u, [{ key: "card" }])
  const res = await call(DELETE, "DELETE", "/api/account")
  expect(res).toEqual({ status: 200, body: { success: true } }) // not a 3xx: fetch would follow it as DELETE / (405)
  expect((await admin.from("users").select("id").eq("id", u.id)).data).toEqual([])
  expect((await admin.from("recommendation_cache").select("id").eq("user_id", u.id)).data).toEqual([])
  expect((await admin.from("users").select("id").eq("id", u.by)).data).toHaveLength(1)
  expect(signOut).toHaveBeenCalledWith({ redirect: false })
})

it("a failed delete answers 500, keeps the user and leaves the session alone", async () => {
  const u = await newUser()
  kit.failing({ table: "users", method: "DELETE" })
  expect((await call(DELETE, "DELETE", "/api/account")).status).toBe(500)
  expect((await admin.from("users").select("id").eq("id", u.id)).data).toHaveLength(1)
  expect(signOut).not.toHaveBeenCalled()
})
