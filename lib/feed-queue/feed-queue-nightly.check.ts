/**
 * The nightly job (cron/recommendations) and the paged reads, on the real schema (#288). Legend in feed-queue.check.ts.
 * The job touches every user's rows. In `npm run check` the database holds nothing else, so counts are exact; run
 * against a database with other users in it, the counts are only checked to be at least this user's.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { admin, call, cleanup, countingClient, kit, newUser, recorded, rowsOf, seedRows as seedKit, statesOf, type Spec, type U } from "./check-kit"
import { GET as nightly } from "@/app/api/cron/recommendations/route"
import { getHistoryPage } from "@/lib/history/query"
import { loadStats } from "@/app/(app)/stats/stats-data"
import { loadPassCut } from "@/lib/recommendation/pass-cut"
import { preloadExclusionRows } from "@/lib/recommendation/exclusions"

const rec = (name: string, actual: unknown) => recorded("feed-queue-nightly", name, actual)
afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

// The nightly job works on every user's rows by design, so the other user's copy of them is not a bystander here.
const seedRows = (u: U, specs: Spec[]) => seedKit(u, specs, { mirror: false })
const run = () => call(nightly, "GET", "/api/cron/recommendations")
const M = (key: string, created: number, rest: Partial<Spec> = {}): Spec => ({ key, created, minutes: true, expires: 30 * 1440, ...rest })
const D3 = 3 * 1440
const D30 = 30 * 1440

describe("nightly expiry: unseen rows older than 3 days", () => {
  it("expires just outside 3 days, keeps just inside, and spares every exception", async () => {
    const a = await newUser()
    await seedRows(a, [
      M("inside", -(D3 - 5)), // 2 days 23 h 55 min old: kept
      M("outside", -(D3 + 5)), // 3 days 5 min old: expired now
      M("soon", -(D3 + 5), { expires: 1 }), // would expire in a minute anyway: still stamped
      M("alreadyExpired", -(D3 + 5), { expires: -2 * 1440 }), // not re-stamped, so the 30-day clock keeps running
      M("seenOld", -(D3 + 5), { seen: -(D3 + 5) }), // a rated or saved row is not expired
      M("dismissedOld", -(D3 + 5), { seen: -(D3 + 5), skip: -(D3 + 5) }),
    ])
    const b = await newUser() // every user's rows, not only the signed-in one
    await seedRows(b, [M("outside", -(D3 + 5)), M("inside", -(D3 - 5))])
    const answer = await run()
    expect((answer.body as { expired: number }).expired).toBeGreaterThanOrEqual(3) // a: outside, soon; b: outside
    rec("nightly: expiry", { status: answer.status, a: await rowsOf(a), b: await rowsOf(b) })
  })

  it("more than 1000 rows in one night are all expired", async () => {
    const u = await newUser()
    await seedRows(u, Array.from({ length: 1100 }, (_, i) => M(`r${i}`, -(D3 + 5))))
    const answer = await run()
    // PostgREST's 1000-row cap does not apply to what an UPDATE returns, so the count is exact
    rec("nightly: expiry of 1100", { status: answer.status, expiredAtLeast1100: (answer.body as { expired: number }).expired >= 1100, states: await statesOf(u) })
  })

  it("a failed expiry answers 500 and prunes nothing", async () => {
    const u = await newUser()
    await seedRows(u, [M("outside", -(D3 + 5)), M("old", -40 * 1440, { expires: -(D30 + 5) })])
    kit.failing({ table: "recommendation_cache", method: "PATCH" })
    const answer = await run()
    rec("nightly: expiry fails", { answer, rows: await rowsOf(u) })
  })
})

describe("nightly prune: rows expired more than 30 days", () => {
  const old = (key: string, rest: Partial<Spec> = {}): Spec => M(key, -40 * 1440, { expires: -(D30 + 5), ...rest })
  const seed = async (u: U) => {
    await seedRows(u, [
      M("inside", -40 * 1440, { expires: -(D30 - 5) }), // expired 29 days 23 h 55 min ago: kept
      old("outside"), // expired 30 days 5 min ago: deleted
      old("seenNoVerdict", { seen: -35 * 1440 }),
      old("liked", { seen: -35 * 1440 }),
      old("passed", { seen: -35 * 1440 }),
      old("saved", { seen: -35 * 1440 }),
      old("undone", { seen: -35 * 1440 }), // the verdict was taken back
      old("unseenLiked"), // a verdict on an unseen row does not keep it
      old("dismissed", { seen: -35 * 1440, skip: -35 * 1440 }),
      old("skipOnly", { skip: -35 * 1440 }),
    ])
    await admin.from("feedback").insert([
      { user_id: u.id, artist_id: u.ids.liked, signal: "thumbs_up" },
      { user_id: u.id, artist_id: u.ids.passed, signal: "thumbs_down" },
      { user_id: u.id, artist_id: u.ids.undone, signal: "thumbs_up", deleted_at: new Date().toISOString() },
      { user_id: u.id, artist_id: u.ids.unseenLiked, signal: "thumbs_up" },
    ])
    await admin.from("saves").insert({ user_id: u.id, artist_id: u.ids.saved, artist_name: "x" })
  }

  it("deletes just outside 30 days and keeps just inside, dismissed rows and rows with a live verdict or save", async () => {
    const u = await newUser()
    await seed(u)
    const answer = await run()
    expect((answer.body as { deleted: number }).deleted).toBeGreaterThanOrEqual(4)
    rec("nightly: prune", { status: answer.status, rows: await rowsOf(u) })
  })

  it("a failed prune deletes nothing (no fallback to a plain delete) and still answers success", async () => {
    const u = await newUser()
    await seed(u)
    kit.failing({ table: "rpc/rpc_prune_recommendation_cache" })
    const answer = await run()
    rec("nightly: prune fails", { answer, rows: await rowsOf(u) })
  })
})

describe("reads that page past PostgREST's 1000-row cap", () => {
  const seedRows = seedKit // these reads are per user: the other user's copy is a bystander again
  const SEEN_AND_DISMISSED: Spec[] = Array.from({ length: 1100 }, (_, i) => ({ key: `r${i}`, seen: -1, skip: -1 }))

  it("the exclusion reads (seen in 7 days, dismissed) return every row", async () => {
    const u = await newUser()
    await seedRows(u, SEEN_AND_DISMISSED)
    kit.clearCounts()
    const pre = preloadExclusionRows(countingClient(), u.id)
    const [seen, skipped] = await Promise.all([pre.seen, pre.skipped])
    rec("paging: exclusions", { seen: seen.data?.length, skipped: skipped.data?.length, errors: [seen.error, skipped.error], requests: kit.counts("recommendation_cache") })
  })

  it("the pass-cut read of verdict dates returns every row: a pass on a row past the 1000th still counts", async () => {
    const u = await newUser()
    await seedRows(u, SEEN_AND_DISMISSED)
    // the row the database lists 1051st by id: on the second page of the read
    const { data: late } = await admin.from("recommendation_cache").select("artist_id, artist_data").eq("user_id", u.id).order("id").range(1050, 1050)
    const passed = late![0].artist_id as string
    const name = (late![0].artist_data as { name: string }).name
    // 100 days old: only the queue row's seen_at (a day old) can give the pass a date inside the 90-day window
    await admin.from("feedback").insert({ user_id: u.id, artist_id: passed, signal: "thumbs_down", created_at: new Date(Date.now() - 100 * 86_400_000).toISOString() })
    kit.lastfm.similars.set(name, [{ name: `${u.tag}-twin`, match: 0.9 }])
    const pre = preloadExclusionRows(countingClient(), u.id)
    await Promise.all(Object.values(pre))
    kit.clearCounts()
    const cut = await loadPassCut(countingClient(), u.id, pre)
    rec("paging: pass-cut", { cutOfTwin: cut(`${u.tag}-twin`), cutOfOther: cut(`${u.tag}-other`), requests: kit.counts("recommendation_cache") })
  })

  it("Discovered on the Stats page counts every seen row", async () => {
    const u = await newUser()
    await seedRows(u, SEEN_AND_DISMISSED)
    const stats = await loadStats(countingClient(), u.id)
    rec("paging: stats", { totalDiscovered: stats.totalDiscovered })
  })

  it("History pages by offset, and hasMore is exact at the boundary", async () => {
    const u = await newUser()
    await seedRows(u, SEEN_AND_DISMISSED.map((s, i) => ({ ...s, skip: null, seen: -1 - i / 10_000 })))
    const page = async (offset: number, limit: number) => {
      const { history, hasMore } = await getHistoryPage(countingClient(), u.id, { offset, limit })
      return { n: history.length, hasMore }
    }
    rec("paging: history", { first: await page(0, 50), boundary: await page(1000, 100), past: await page(1050, 100), beyond: await page(1100, 100) })
  })
})
