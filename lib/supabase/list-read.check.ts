// readIn on the real PostgREST: a by-name read past the 1000-row cap still lands.
import { randomUUID } from "node:crypto"
import { afterEach, expect, it } from "vitest"
import { admin } from "@/lib/feed-queue/check-kit"
import { readIn } from "./list-read"

const prefix = `chklr${randomUUID().slice(0, 8)}`
afterEach(async () => {
  await admin.from("artists").delete().like("name_lower", `${prefix}%`)
})

const artist = (nameLower: string) => ({ name: nameLower, name_lower: nameLower })

it("200 names of 6 rows each (1200 rows, past the cap) all come back, without an error", async () => {
  const names = Array.from({ length: 200 }, (_, i) => `${prefix}-${i}`)
  const { error } = await admin.from("artists").insert(names.flatMap((n) => Array.from({ length: 6 }, () => artist(n))))
  expect(error).toBeNull()
  const out = await readIn<{ name_lower: string }>(() => admin.from("artists").select("name_lower"), "name_lower", names)
  expect([out.data.length, out.error]).toEqual([1200, null])
})
