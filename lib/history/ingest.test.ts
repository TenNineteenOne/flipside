/** The rows a pull writes are checked on the real database (ingest.check.ts); here: the name list in the read-back (#352). */
import { describe, expect, it, vi } from "vitest"
import { createFakeSupabase } from "@/lib/recommendation/__fixtures__/fake-supabase"
import type { createServiceClient } from "@/lib/supabase/server"
import { saveListens } from "./ingest"

describe("saveListens read-back", () => {
  it("finds names holding , ( ) quotes and backslashes, so a second pull inserts nothing", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {})
    const db = createFakeSupabase({ listened_artists: [] })
    const client = db.client as unknown as ReturnType<typeof createServiceClient>
    const listens = ['Say "Hi", (Now)', "Back\\slash, (x)", 'Quote"Only', "Plain"].map((name) => ({ name, plays: 3 }))
    await saveListens(client, "u1", "lastfm", listens)
    db.queries.length = 0
    await saveListens(client, "u1", "lastfm", listens)
    expect(db.tables.listened_artists).toHaveLength(4)
    expect(db.queries.filter((q) => q.op === "insert")).toEqual([])
  })
})
