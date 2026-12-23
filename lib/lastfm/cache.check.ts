// The read-ahead of getInfo / getSimilar cache rows on the real `lastfm_cache` table: names with , ( ) quotes and
// backslashes must come back in the one batch read, or the id-resolver's prefetch loses exactly on those batches (#352).
import { randomUUID } from "node:crypto"
import { afterEach, expect, it } from "vitest"
import { admin, kit } from "@/lib/feed-queue/check-kit"
import { cached, prefetchCacheRows } from "./cache"

const prefix = `chk352-${randomUUID().slice(0, 8)}`
afterEach(async () => {
  await admin.from("lastfm_cache").delete().like("key", `${prefix}%`)
})

it("a prefetch of names holding , ( ) quotes and backslashes is one read, and each name is then served from it", async () => {
  const names = [`${prefix} Say "Hi", (Now)`, `${prefix} Back\\slash, (x)`, `${prefix} Quote"Only`, `${prefix} Plain`]
  const payload = { genres: ["jazz"], popularity: 40 }
  const { error } = await admin.from("lastfm_cache").insert(names.map((n) => ({ kind: "getInfo", key: n.toLowerCase(), payload, fetched_at: new Date().toISOString() })))
  expect(error).toBeNull()
  kit.clearCounts()
  await prefetchCacheRows("getInfo", names.map((n) => n.toUpperCase().replace(prefix.toUpperCase(), prefix)))
  const live = async () => { throw new Error("live call") }
  for (const n of names) expect(await cached("getInfo", n, live)).toEqual(payload)
  // One batch read, no per-name read.
  expect(kit.counts("lastfm_cache")).toEqual({ "lastfm_cache GET": 1 })
})

it("search keys holding , ( ) and quotes asked together are one batched read, each answered from it", async () => {
  const keys = [`${prefix} a, (b) "c":8`, `${prefix} d\\e, (f):8`, `${prefix} plain:8`]
  const hits = [{ name: "Hit", mbid: null, listeners: 1, imageUrl: null }]
  const { error } = await admin.from("lastfm_cache").insert(keys.map((k) => ({ kind: "search", key: k, payload: hits, fetched_at: new Date().toISOString() })))
  expect(error).toBeNull()
  kit.clearCounts()
  const live = async () => { throw new Error("live call") }
  expect(await Promise.all(keys.map((k) => cached("search", k, live)))).toEqual(keys.map(() => hits))
  expect(kit.counts("lastfm_cache")).toEqual({ "lastfm_cache GET": 1 })
})
