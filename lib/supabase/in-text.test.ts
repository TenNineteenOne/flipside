import { describe, expect, it } from "vitest"
import { createFakeSupabase } from "@/lib/recommendation/__fixtures__/fake-supabase"
import { inText } from "./in-text"

describe("inText", () => {
  it("quotes every value and escapes quotes and backslashes", () => {
    expect(inText(["a", 'b"c', "d\\e", "f, (g)"])).toBe('("a","b\\"c","d\\\\e","f, (g)")')
  })
  it("drops repeats", () => expect(inText(["a", "a"])).toBe('("a")'))
  it("an empty list is an empty list", () => expect(inText([])).toBe("()"))
  it("keeps the empty string, spaces at either end, and unicode", () => {
    expect(inText(["", " lead", "trail ", "Björk", "坂本龍一", "😀"])).toBe('(""," lead","trail ","Björk","坂本龍一","😀")')
  })

  // The fake parses the list the way PostgREST does, so a name only survives the round trip if it was quoted right.
  it("round trips through the fake's parser, and the old `.in()` quoting does not", async () => {
    const names = ["", " lead", "trail ", 'Say "Hi", (Now)', "Back\\slash", "a,b", "😀", "plain"]
    const db = createFakeSupabase({ t: [...names, "other"].map((name) => ({ name })) })
    const { data } = await db.client.from("t").select("name").filter("name", "in", inText(names))
    expect((data as { name: string }[]).map((r) => r.name).sort()).toEqual([...names].sort())
    // postgrest-js `.in()` only quotes a value holding , ( ): the fake refuses an unquoted value with a quote in it.
    const raw = await db.client.from("t").select("name").in("name", ['Say "Hi", (Now)'])
    expect(raw.data).toEqual([])
  })
})
