// readIn on the real PostgREST: a by-name read past the 1000-row cap still lands, and the values it leaves unquoted
// (letters, digits, `_ . * -`) are read as text, never as SQL null, booleans or numbers.
import { randomUUID } from "node:crypto"
import { afterEach, expect, it } from "vitest"
import { admin } from "@/lib/feed-queue/check-kit"
import { readIn } from "./list-read"

const prefix = `chklr${randomUUID().slice(0, 8)}`
afterEach(async () => {
  await admin.from("artists").delete().like("name_lower", `${prefix}%`)
  await admin.from("artists").delete().in("name_lower", PLAIN)
})

const artist = (nameLower: string) => ({ name: nameLower, name_lower: nameLower })
const PLAIN = ["null", "true", "false", "1999", "*", "a.b", "-"]

it("200 names of 6 rows each (1200 rows, past the cap) all come back, without an error", async () => {
  const names = Array.from({ length: 200 }, (_, i) => `${prefix}-${i}`)
  const { error } = await admin.from("artists").insert(names.flatMap((n) => Array.from({ length: 6 }, () => artist(n))))
  expect(error).toBeNull()
  const out = await readIn<{ name_lower: string }>(() => admin.from("artists").select("name_lower"), "name_lower", names)
  expect([out.data.length, out.error]).toEqual([1200, null])
})

it("null, true, false, 1999, *, a.b and - match only themselves on a text column", async () => {
  const { error } = await admin.from("artists").insert([...PLAIN, `${prefix}-other`].map(artist))
  expect(error).toBeNull()
  for (const v of PLAIN) {
    const out = await readIn<{ name_lower: string }>(() => admin.from("artists").select("name_lower"), "name_lower", [v])
    expect([v, out.data.map((r) => r.name_lower), out.error]).toEqual([v, [v], null])
  }
  const all = await readIn<{ name_lower: string }>(() => admin.from("artists").select("name_lower"), "name_lower", PLAIN)
  expect(all.data.map((r) => r.name_lower).sort()).toEqual([...PLAIN].sort())
})

it("on a uuid column they are refused as text that is not a uuid, never matched as SQL null", async () => {
  const { data: rows, error } = await admin.from("artists").insert(artist(`${prefix}-uuid`)).select("id")
  expect(error).toBeNull()
  const id = rows![0].id as string
  for (const v of PLAIN) {
    const out = await readIn<{ id: string }>(() => admin.from("artists").select("id"), "id", [v, id])
    expect([v, out.data, out.error?.message]).toEqual([v, [], expect.stringContaining("invalid input syntax for type uuid")])
  }
  expect(await readIn(() => admin.from("artists").select("id"), "id", [id])).toEqual({ data: [{ id }], error: null })
})
