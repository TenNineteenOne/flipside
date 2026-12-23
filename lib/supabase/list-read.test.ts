/** The list-read module: chunks sized to the URL limit (#349, review 3 defect 4), every value quoted (#352). */
import { randomUUID } from "node:crypto"
import { createClient } from "@supabase/supabase-js"
import { describe, expect, it } from "vitest"
import { createFakeSupabase, parsePostgrestList } from "@/lib/recommendation/__fixtures__/fake-supabase"
import { inChunks, readIn } from "./list-read"

/** A client that records each request URL and answers `[]`. */
function recorder() {
  const urls: string[] = []
  const fetch = async (input: string | URL | Request) => (urls.push(String(input)), Response.json([]))
  return { urls, client: createClient("https://abcdefghijklmnopqrst.supabase.co", "key", { global: { fetch } }) }
}

describe("inChunks", () => {
  it("quotes every value but a plain one, and escapes quotes and backslashes", () => {
    expect(inChunks(["a-1.b_*", 'b"c', "d\\e", "f, (g)", "a b"])).toEqual(['(a-1.b_*,"b\\"c","d\\\\e","f, (g)","a b")'])
  })
  it("drops repeats, keeps the empty string, spaces at either end and unicode", () => {
    expect(inChunks(["a", "a", "", " lead", "trail ", "Björk", "坂本龍一", "😀"])).toEqual(['(a,""," lead","trail ","Björk","坂本龍一","😀")'])
  })
  it("no values, no chunk", () => expect(inChunks([])).toEqual([]))
  it("200 uuids to a chunk", () => {
    expect(inChunks(Array.from({ length: 401 }, randomUUID)).map((l) => parsePostgrestList(l)?.length)).toEqual([200, 200, 1])
  })
  it("200 short names to a chunk, whatever their length allows", () => {
    expect(inChunks(Array.from({ length: 450 }, (_, i) => `n${i}`)).map((l) => parsePostgrestList(l)?.length)).toEqual([200, 200, 50])
  })
  it("a value longer than a chunk goes alone", () => {
    const long = "x".repeat(20_000)
    expect(inChunks(["a", long, "b"]).map((l) => parsePostgrestList(l))).toEqual([["a"], [long], ["b"]])
  })
})

describe("readIn", () => {
  it("every request stays under 12 KB of URL, for the widest select, uuids or non-Latin names, and PostgREST's echo of it too", async () => {
    const { urls, client } = recorder()
    const names = Array.from({ length: 600 }, (_, i) => `Сергей Рахманинов и оркестр ${i}`)
    await readIn(() => client.from("artists").select("id, spotify_id, name, genres, image_url, artist_color"), "id", Array.from({ length: 200 }, randomUUID))
    await readIn(() => client.from("artists").select("id, spotify_id, name, name_lower, genres, popularity, image_url"), "name_lower", names)
    expect(urls.length).toBeGreaterThan(3)
    for (const url of urls) {
      expect(url.length).toBeLessThan(12_000)
      // PostgREST's Content-Location escapes each non-ASCII byte twice: %D0 → %C3%90.
      expect(url.replace(/%[89A-F][0-9A-F]/g, "%C3%90").length).toBeLessThan(12_000)
    }
  })

  it("merges the rows of every chunk; the first failure comes back with the rows that were read", async () => {
    const ids = Array.from({ length: 450 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`)
    const fake = createFakeSupabase({ t: ids.map((id) => ({ id })) })
    const ok = await readIn<{ id: string }>(() => fake.client.from("t").select("id"), "id", ids)
    expect([ok.data.length, ok.error]).toEqual([450, null])
    let n = 0
    const failing = await readIn<{ id: string }>(() => {
      const q = fake.client.from("t").select("id")
      if (++n === 2) return { filter: () => Promise.resolve({ data: null, error: { message: "boom" } }) }
      if (n === 3) return { filter: () => Promise.reject(new Error("thrown")) }
      return q
    }, "id", ids)
    expect([failing.data.length, failing.error]).toEqual([200, { message: "boom" }])
  })

  it("a chunk at the 1000-row cap is read again in halves; only one value at the cap is a failure", async () => {
    // Each value has 6 rows (up to 16 artists rows share a name), cut at the cap as PostgREST does.
    const lists: number[] = []
    const query = () => ({
      filter: async (_c: string, _o: "in", list: string) => {
        const values = parsePostgrestList(list)!
        lists.push(values.length)
        const rows = values.flatMap((v) => Array.from({ length: v === "huge" ? 1000 : 6 }, (_, i) => ({ id: `${v}/${i}` })))
        return { data: rows.slice(0, 1000), error: null }
      },
    })
    const values = Array.from({ length: 200 }, (_, i) => `v${i}`)
    const out = await readIn<{ id: string }>(query, "id", values)
    expect([out.data.length, out.error]).toEqual([1200, null])
    expect(lists).toEqual([200, 100, 100])
    const capped = await readIn<{ id: string }>(query, "id", ["huge", "v1"])
    expect(capped).toEqual({ data: Array.from({ length: 6 }, (_, i) => ({ id: `v1/${i}` })), error: { message: "in read hit the 1000-row cap" } })
  })

  it("at most 4 chunks are in flight at once", async () => {
    let inFlight = 0
    let peak = 0
    const query = () => ({
      filter: async () => {
        peak = Math.max(peak, ++inFlight)
        await new Promise((r) => setTimeout(r, 5))
        inFlight--
        return { data: [], error: null }
      },
    })
    await readIn(query, "id", Array.from({ length: 4000 }, randomUUID))
    expect(peak).toBe(4)
  })

  it("no values: no request", async () => {
    const { urls, client } = recorder()
    expect(await readIn(() => client.from("t").select("id"), "id", [])).toEqual({ data: [], error: null })
    expect(urls).toEqual([])
  })

  // The fake parses the list the way PostgREST does, so a name only survives the round trip if it was quoted right.
  it("names with quotes, commas, parentheses and backslashes round trip, and the old `.in()` quoting does not", async () => {
    const names = ["", " lead", "trail ", 'Say "Hi", (Now)', "Back\\slash", "a,b", "😀", "plain"]
    const db = createFakeSupabase({ t: [...names, "other"].map((name) => ({ name })) })
    const { data } = await readIn<{ name: string }>(() => db.client.from("t").select("name"), "name", names)
    expect(data.map((r) => r.name).sort()).toEqual([...names].sort())
    // postgrest-js `.in()` only quotes a value holding , ( ): the fake refuses an unquoted value with a quote in it.
    const raw = await db.client.from("t").select("name").in("name", ['Say "Hi", (Now)'])
    expect(raw.data).toEqual([])
  })
})
