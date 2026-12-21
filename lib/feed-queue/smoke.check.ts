import { expect, it } from "vitest"
import { admin } from "./check-kit"

// The runner's own check: `fv test` reached this stack's database and it has the real schema.
it("talks to this stack's own database and sees the queue table", async () => {
  expect(process.env.NEXT_PUBLIC_SUPABASE_URL).toBe(`http://127.0.0.1:${process.env.FV_API_PORT}`)
  const { error } = await admin.from("recommendation_cache").select("id", { count: "exact", head: true })
  expect(error).toBeNull()
})
