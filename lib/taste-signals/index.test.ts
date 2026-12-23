import { describe, expect, it } from "vitest"
import { createFakeSupabase } from "@/lib/recommendation/__fixtures__/fake-supabase"
import { readTasteSignals } from "."

describe("touchedGenres", () => {
  it("rejects on a failed read, so the far pool never calls played genres untouched (#349)", async () => {
    const { client } = createFakeSupabase({ listened_artists: [] }, { fail: { listened_artists: "error" } })
    await expect(readTasteSignals(client, "u1").touchedGenres()).rejects.toThrow(/listened genres read failed/)
  })
})
