/** The nightly job's login_attempts cleanup on the real schema. The expiry and prune steps are in lib/feed-queue/feed-queue-nightly.check.ts. */
import { randomUUID } from "node:crypto"
import { afterEach, expect, it, vi } from "vitest"
import { admin, call, kit } from "@/lib/feed-queue/check-kit"
import { GET } from "./route"

const HASHES: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await admin.from("login_attempts").delete().in("ip_hash", HASHES.splice(0))
  kit.reset()
})

async function attempts() {
  const tag = randomUUID()
  const at = (ms: number) => new Date(Date.now() - ms).toISOString()
  const rows = [{ ip_hash: `${tag}-stale`, attempt_count: 3, window_start: at(2 * 86_400_000) }, { ip_hash: `${tag}-fresh`, attempt_count: 1, window_start: at(60_000) }]
  HASHES.push(...rows.map((r) => r.ip_hash))
  expect((await admin.from("login_attempts").insert(rows)).error).toBeNull()
  return async () => ((await admin.from("login_attempts").select("ip_hash").like("ip_hash", `${tag}-%`)).data ?? []).map((r) => r.ip_hash.slice(tag.length + 1)).sort()
}

it("deletes login_attempts rows older than 24 hours and keeps recent ones", async () => {
  const left = await attempts()
  expect((await call(GET, "GET", "/api/cron/recommendations")).status).toBe(200)
  expect(await left()).toEqual(["fresh"])
})

it("a failed login_attempts delete is logged and does not fail the job", async () => {
  const left = await attempts()
  const err = vi.spyOn(console, "error").mockImplementation(() => {})
  kit.failing({ table: "login_attempts", method: "DELETE" })
  expect((await call(GET, "GET", "/api/cron/recommendations")).status).toBe(200)
  expect(err).toHaveBeenCalledWith("[cron/recommendations] login_attempts delete error:", "injected failure")
  expect(await left()).toEqual(["fresh", "stale"])
})
