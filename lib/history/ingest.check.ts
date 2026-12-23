/** Listens in, listened_artists rows out, on the real schema: its unique indexes, the play_count rule and the resolve pass (#215, #222, #348). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { admin, cleanup, countingClient, kit, newUser, type U } from "@/lib/feed-queue/check-kit"
import { resolveListens, saveListens, type ListenSource } from "./ingest"

const OLD = "2026-01-01T00:00:00.000Z"
let u: U
beforeEach(async () => {
  u = await newUser()
  vi.spyOn(console, "log").mockImplementation(() => {})
})
afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

/** The name as the check wrote it: every artist name carries the user's tag so cleanup finds what the resolve pass makes. */
const n = (name: string) => `${u.tag}-${name}`
const bare = (name: string) => name.replace(`${u.tag}-`, "")
/** Last.fm does not know these names: they stay name-only (by default it knows every name and the resolve pass makes the artist). */
const unknown = (...names: string[]) => names.forEach((x) => kit.lastfm.enrichment.set(n(x).toLowerCase(), null))
const listen = (name: string, plays?: number) => ({ name: n(name), plays })
/** A whole pull's worth, the way lib/history/pull.ts runs it. */
const ingest = async (source: ListenSource, listens: { name: string; plays?: number }[], userId = u.id) => {
  await saveListens(countingClient(), userId, source, listens)
  await resolveListens(countingClient(), userId)
}
const rows = async (userId = u.id) =>
  (await admin.from("listened_artists").select("*").eq("user_id", userId).order("lastfm_artist_name")).data!
/** The columns a source writes, minus generated ids and timestamps. */
const shape = (r: Record<string, unknown>) => [bare(r.lastfm_artist_name as string), r.source, r.play_count, r.artist_id]
const seed = async (name: string, source: ListenSource, playCount: number, extra: Record<string, unknown> = {}, userId = u.id) => {
  const { error } = await admin.from("listened_artists").insert({
    user_id: userId, artist_id: null, lastfm_artist_name: n(name), source, play_count: playCount,
    last_seen_at: OLD, id_resolution_attempted_at: new Date().toISOString(), ...extra,
  })
  if (error) throw new Error(error.message)
}
/** Whether a sync marked the row as seen (the database answers times in its own zone). */
const touched = (r: Record<string, unknown>) => Date.parse(r.last_seen_at as string) > Date.parse(OLD)
const artistsMadeFor = async () => (await admin.from("artists").select("id").like("name_lower", `${u.tag}-%`)).data!

describe("listens in, listened_artists rows out", () => {
  it("listens become name-only rows, one per name, and the resolve pass runs over them", async () => {
    unknown("Unknown Artist")
    await ingest("statsfm", [listen("Unknown Artist"), listen("Unknown Artist")])
    expect(await artistsMadeFor()).toHaveLength(0)
    expect((await rows()).map(shape)).toEqual([["Unknown Artist", "statsfm", 1, null]])
    expect((await rows())[0].id_resolution_attempted_at).toBeTruthy() // resolve pass ran
  })

  it("updates existing rows instead of inserting duplicates, and never lowers their count", async () => {
    unknown("Boards of Canada")
    await seed("Aphex Twin", "lastfm", 7)
    await ingest("lastfm", [listen("Aphex Twin"), listen("Boards of Canada")])
    expect((await rows()).map(shape)).toEqual([
      ["Aphex Twin", "lastfm", 7, null],
      ["Boards of Canada", "lastfm", 1, null],
    ])
    expect(touched((await rows())[0])).toBe(true)
  })

  it("the resolve pass turns a confirmed name-only row into an artist_id row", async () => {
    unknown("New Band")
    const id = crypto.randomUUID()
    await admin.from("artists").insert({ id, name: n("Radiohead"), name_lower: n("radiohead"), genres: ["indie"], popularity: 30 })
    await ingest("lastfm", [listen("Radiohead"), listen("New Band")])
    // Radiohead: unambiguous table hit. New Band: getInfo was null on this run.
    expect((await rows()).map(shape)).toEqual([
      ["New Band", "lastfm", 1, null],
      ["Radiohead", "lastfm", 1, id],
    ])
  })

  it("throws when the existing-rows select fails, so the sync is not reported as a success", async () => {
    kit.failing({ table: "listened_artists", method: "GET" })
    await expect(ingest("lastfm", [listen("A")])).rejects.toThrow("Batch select error")
  })

  it("throws on a batch insert error that is not a unique violation", async () => {
    kit.failing({ table: "listened_artists", method: "POST" })
    await expect(ingest("lastfm", [listen("A")])).rejects.toThrow("Batch insert error: injected failure")
    expect(await rows()).toEqual([])
  })

  describe("a unique violation on the batch (another source inserted a name just before)", () => {
    // The batch insert is the request with `columns=`; a one-row insert has none.
    const batch = (q: string) => q.includes("columns=")
    const race = (...racing: [string, number][]) =>
      kit.before({ table: "listened_artists", method: "POST", has: batch }, async () => { for (const [name, plays] of racing) await seed(name, "statsfm", plays) })

    it("retries per row: the raced rows are raised to this source's count, never lowered; the rest land", async () => {
      unknown("A", "B", "C")
      race(["A", 1], ["C", 600])
      await ingest("lastfm", [listen("A", 500), listen("B", 9), listen("C", 500)])
      expect((await rows()).map(shape)).toEqual([
        ["A", "statsfm", 500, null],
        ["B", "lastfm", 9, null],
        ["C", "statsfm", 600, null],
      ])
    })

    it("any other error on a retried row throws", async () => {
      race(["A", 1])
      kit.failing({ table: "listened_artists", method: "POST", has: (q) => !batch(q) })
      await expect(ingest("lastfm", [listen("A")])).rejects.toThrow("Row insert error: injected failure")
    })
  })
})

describe("names the request URL has to quote (#352)", () => {
  // postgrest-js quotes a value holding , ( ) but does not escape a " or \ inside it, so these broke the read-back.
  const odd = ["Earth, Wind & Fire (live)", 'Say "Hi", (Now)', "Back\\slash, (x)", 'Quote"Only', "Plain Name"]

  it("a pull whose names hold , ( ) quotes and backslashes reads its rows back, on every pull", async () => {
    unknown(...odd)
    const listens = odd.map((x) => listen(x, 5))
    await ingest("lastfm", listens)
    kit.clearCounts()
    await ingest("lastfm", listens.map((l) => ({ ...l, plays: 9 })))
    // Found by the read-back, not re-inserted and rescued by the unique-violation retry.
    expect(kit.counts("listened_artists")["listened_artists POST"]).toBeUndefined()
    const got = await rows()
    expect(got).toHaveLength(odd.length)
    expect(got.every((r) => r.play_count === 9)).toBe(true)
  })
})

describe("the resolve pass merging into a row that holds no name (#352)", () => {
  it("names the surviving row, so the next pull finds it by name instead of re-resolving", async () => {
    const id = crypto.randomUUID()
    await admin.from("artists").insert({ id, name: n("Radiohead"), name_lower: n("radiohead"), genres: ["indie"], popularity: 30 })
    // The survivor: an artist_id row from an old stats.fm sync, with no name.
    await seed("Survivor", "statsfm", 10, { artist_id: id, lastfm_artist_name: null })
    await ingest("lastfm", [listen("Radiohead", 40)])
    expect((await rows()).map(shape)).toEqual([["Radiohead", "statsfm", 40, id]])
    // Second pull: the name is on the survivor now, so nothing new is inserted or looked up.
    kit.lastfm.reset()
    await ingest("lastfm", [listen("Radiohead", 40)])
    expect((await rows()).map(shape)).toEqual([["Radiohead", "statsfm", 40, id]])
    expect(kit.lastfm.calls.enrich).toEqual([])
  })

  it("review 3 defect 6: a raise that lands on the survivor during the merge is kept, not written over", async () => {
    const id = crypto.randomUUID()
    await admin.from("artists").insert({ id, name: n("Radiohead"), name_lower: n("radiohead"), genres: ["indie"], popularity: 30 })
    await seed("Survivor", "statsfm", 10, { artist_id: id, lastfm_artist_name: null })
    const target = (await admin.from("listened_artists").select("id").eq("user_id", u.id).eq("artist_id", id).single()).data!.id as string
    // Another sync raises the survivor to 90 after the merge read it at 10, before the merge writes.
    kit.before({ table: "listened_artists", method: "PATCH", has: `id=eq.${target}` }, async () => {
      const { error } = await admin.from("listened_artists").update({ play_count: 90 }).eq("id", target)
      if (error) throw new Error(error.message)
    })
    await ingest("lastfm", [listen("Radiohead", 40)])
    expect((await rows()).map(shape)).toEqual([["Radiohead", "statsfm", 90, id]])
  })

  it("a newer last_seen_at that lands on the survivor during the merge is kept, and the survivor is still named", async () => {
    const id = crypto.randomUUID()
    await admin.from("artists").insert({ id, name: n("Radiohead"), name_lower: n("radiohead"), genres: ["indie"], popularity: 30 })
    await seed("Survivor", "statsfm", 10, { artist_id: id, lastfm_artist_name: null })
    const target = (await admin.from("listened_artists").select("id").eq("user_id", u.id).eq("artist_id", id).single()).data!.id as string
    const later = new Date(Date.now() + 3_600_000).toISOString()
    // Another sync marks the survivor seen after the merge read it at OLD, before the merge writes.
    kit.before({ table: "listened_artists", method: "PATCH", has: `id=eq.${target}` }, async () => {
      const { error } = await admin.from("listened_artists").update({ last_seen_at: later }).eq("id", target)
      if (error) throw new Error(error.message)
    })
    await ingest("lastfm", [listen("Radiohead", 40)])
    const [row] = await rows()
    expect(shape(row)).toEqual(["Radiohead", "statsfm", 40, id])
    expect(Date.parse(row.last_seen_at as string)).toBe(Date.parse(later))
  })

  it("a name another merge gave the survivor first is kept, not written over", async () => {
    const id = crypto.randomUUID()
    await admin.from("artists").insert({ id, name: n("Radiohead"), name_lower: n("radiohead"), genres: ["indie"], popularity: 30 })
    // Higher count and newer: the merge's only write is the name.
    await seed("Survivor", "statsfm", 100, { artist_id: id, lastfm_artist_name: null, last_seen_at: new Date(Date.now() + 3_600_000).toISOString() })
    const target = (await admin.from("listened_artists").select("id").eq("user_id", u.id).eq("artist_id", id).single()).data!.id as string
    // The other source's merge names the survivor after this one read it nameless, before this one writes.
    kit.before({ table: "listened_artists", method: "PATCH", has: `id=eq.${target}` }, async () => {
      const { error } = await admin.from("listened_artists").update({ lastfm_artist_name: n("The Radiohead") }).eq("id", target)
      if (error) throw new Error(error.message)
    })
    await ingest("lastfm", [listen("Radiohead", 40)])
    expect((await rows()).map(shape)).toEqual([["The Radiohead", "statsfm", 100, id]])
  })
})

describe("real play counts (#215)", () => {
  it("an artist played 500 times is stored as 500 by the first sync that sees them", async () => {
    unknown("Radiohead", "Once", "Burial")
    await ingest("lastfm", [listen("Radiohead", 500), listen("Radiohead", 3), listen("Once", 1)])
    await ingest("statsfm", [listen("Burial", 42)])
    expect((await rows()).map(shape)).toEqual([
      ["Burial", "statsfm", 42, null],
      ["Once", "lastfm", 1, null],
      ["Radiohead", "lastfm", 500, null],
    ])
  })

  it("existing rows (old sync counts) are raised to the real count and never lowered", async () => {
    unknown("Low", "High", "X")
    for (const [name, source, count] of [["Low", "lastfm", 2], ["High", "lastfm", 900], ["X", "statsfm", 1]] as const) await seed(name, source, count)
    await seed("Low", "lastfm", 1, {}, u.by) // another user's row
    await ingest("lastfm", [listen("Low", 500), listen("High", 700)])
    await ingest("statsfm", [listen("X", 60)])
    await ingest("lastfm", [listen("Low", 500)]) // a re-sync adds nothing

    expect((await rows()).map(shape)).toEqual([["High", "lastfm", 900, null], ["Low", "lastfm", 500, null], ["X", "statsfm", 60, null]])
    expect(touched((await rows())[0])).toBe(true) // still marked as seen by this sync
    expect((await rows(u.by)).map(shape)).toEqual([["Low", "lastfm", 1, null]]) // another user's row is untouched
    expect(touched((await rows(u.by))[0])).toBe(false)
  })

  it("a listen without a count is one play, and re-reading the whole list never raises it (#348)", async () => {
    unknown("A", "B")
    await seed("A", "lastfm", 500)
    for (let sync = 0; sync < 7; sync++) await ingest("statsfm", [listen("A"), listen("B")])
    expect((await rows()).map(shape)).toEqual([["A", "lastfm", 500, null], ["B", "statsfm", 1, null]])
    expect(touched((await rows())[0])).toBe(true)
  })

  it("long lists go out in chunks of at most 200 ids, and their rows are read back in pages, not by name (#222)", async () => {
    const listens = Array.from({ length: 450 }, (_, i) => listen(`Artist ${i}`, 10))
    await saveListens(countingClient(), u.id, "lastfm", listens)
    kit.clearCounts()
    await saveListens(countingClient(), u.id, "lastfm", listens.map((l) => ({ ...l, plays: 20 })))
    expect(kit.counts("listened_artists")["listened_artists GET"]).toBe(1) // one 1000-row page, not a request per few names
    const sizes = (param: string) =>
      kit.requests.filter((r) => r.table === "listened_artists").flatMap((r) => {
        const list = new RegExp(`(?:^|&)${param}=in\\.\\((.*?)\\)(?:&|$)`).exec(decodeURIComponent(r.query))
        return list ? [list[1].split(",").length] : []
      })
    expect(Math.max(...sizes("id"))).toBe(200)
    expect(sizes("lastfm_artist_name")).toEqual([])
    expect((await rows()).every((r) => r.play_count === 20)).toBe(true)
    expect(await rows()).toHaveLength(450)
  })

  it("a short list reads its rows back by name, not every row the user has", async () => {
    const listens = Array.from({ length: 120 }, (_, i) => listen(`Short ${i}`, 3))
    await saveListens(countingClient(), u.id, "lastfm", listens)
    kit.clearCounts()
    await saveListens(countingClient(), u.id, "lastfm", listens.map((l) => ({ ...l, plays: 4 })))
    const reads = kit.requests.filter((r) => r.table === "listened_artists" && r.method === "GET")
    expect(reads).toHaveLength(1)
    expect(reads.every((r) => r.query.includes("lastfm_artist_name=in.") && !r.query.includes("limit=1000"))).toBe(true)
    expect((await rows()).every((r) => r.play_count === 4)).toBe(true)
  })

  it("a short list of long non-Latin names is read back in several requests, each under the 16 KB limit, and every row is found", async () => {
    const listens = Array.from({ length: 199 }, (_, i) => listen(`Сергей Рахманинов и симфонический оркестр ${i}`, 3))
    await saveListens(countingClient(), u.id, "lastfm", listens)
    kit.clearCounts()
    await saveListens(countingClient(), u.id, "lastfm", listens.map((l) => ({ ...l, plays: 4 })))
    const reads = kit.requests.filter((r) => r.table === "listened_artists" && r.method === "GET")
    expect(reads.length).toBeGreaterThan(1)
    expect(kit.counts("listened_artists")["listened_artists POST"]).toBeUndefined() // none read as new
    expect((await rows()).filter((r) => r.play_count === 4)).toHaveLength(199)
  })

  describe("a list past 1000 rows (the paged read)", () => {
    const listens = () => Array.from({ length: 1100 }, (_, i) => listen(`Many ${i}`, 3))
    /** Rows per play_count (a plain read stops at 1000 rows). */
    const byCount = async () => {
      const count = async (plays: number) =>
        (await admin.from("listened_artists").select("id", { count: "exact", head: true }).eq("user_id", u.id).eq("play_count", plays)).count
      return { 3: await count(3), 4: await count(4) }
    }

    it("reads the second page too, and every row is found", async () => {
      await saveListens(countingClient(), u.id, "lastfm", listens())
      kit.clearCounts()
      await saveListens(countingClient(), u.id, "lastfm", listens().map((l) => ({ ...l, plays: 4 })))
      const reads = kit.requests.filter((r) => r.table === "listened_artists" && r.method === "GET")
      expect(reads.map((r) => r.query.includes("id=gt."))).toEqual([false, true])
      expect(kit.counts("listened_artists")["listened_artists POST"]).toBeUndefined() // none re-inserted
      expect(await byCount()).toEqual({ 3: 0, 4: 1100 })
    })

    it("a failed second page throws after the first page's rows, and writes nothing", async () => {
      await saveListens(countingClient(), u.id, "lastfm", listens())
      const err = vi.spyOn(console, "error").mockImplementation(() => {})
      kit.failing({ table: "listened_artists", method: "GET", has: "id=gt." })
      await expect(saveListens(countingClient(), u.id, "lastfm", listens().map((l) => ({ ...l, plays: 4 })))).rejects.toThrow("Batch select error")
      expect(err).toHaveBeenCalledWith("[history] page read failed after 1000 rows: injected failure")
      expect(await byCount()).toEqual({ 3: 1100, 4: 0 })
    })
  })

  it("a failed play_count write is logged, not thrown", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {})
    await seed("A", "lastfm", 1)
    kit.failing({ table: "listened_artists", method: "PATCH" })
    await expect(saveListens(countingClient(), u.id, "lastfm", [listen("A", 9)])).resolves.toBeUndefined()
    expect((await rows())[0].play_count).toBe(1)
    expect(err).toHaveBeenCalledWith("[history] ingest source=lastfm Batch update error:", "injected failure")
  })
})
