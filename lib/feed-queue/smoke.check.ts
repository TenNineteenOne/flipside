import fs from "node:fs"
import path from "node:path"
import { expect, it } from "vitest"
import { admin } from "./check-kit"

// The runner's own check: `fv test` reached this stack's database and it has the real schema.
it("talks to this stack's own database and sees the queue table", async () => {
  expect(process.env.NEXT_PUBLIC_SUPABASE_URL).toBe(`http://127.0.0.1:${process.env.FV_API_PORT}`)
  const { error } = await admin.from("recommendation_cache").select("id", { count: "exact", head: true })
  expect(error).toBeNull()
})

// A deleted check file (or its records) must not pass silently: this is the whole set, and a new file is added here on purpose.
it("the check files and their records are the expected set", () => {
  const dir = __dirname
  const names = ["feed-queue", "feed-queue-build", "feed-queue-edges", "feed-queue-nightly"]
  const unrecorded = ["feed-list", "writer", "smoke", "has-live"] // assert directly, no recorded results
  expect(fs.readdirSync(dir).filter((f) => f.endsWith(".check.ts")).sort()).toEqual([...names, ...unrecorded].map((n) => `${n}.check.ts`).sort())
  expect(fs.readdirSync(path.join(dir, "recorded")).sort()).toEqual(names.map((n) => `${n}.json`).sort())
})

it("the taste check and its records are there", () => {
  const dir = path.join(__dirname, "../taste-signals")
  expect(fs.readdirSync(dir).filter((f) => f.endsWith(".check.ts"))).toEqual(["taste-signals.check.ts"])
  expect(fs.readdirSync(path.join(dir, "recorded"))).toEqual(["taste-signals.json"])
})
