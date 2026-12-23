// The doorway's writes and failures on the real `artists` table: what a mint stores, how the unique spotify_id key
// settles a race, the fill-only metadata patch, and how a database error is answered.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { admin, cleanup, countingClient, kit, newUser } from "@/lib/feed-queue/check-kit"
import { ArtistIdentity } from "."
import type { Artist } from "@/lib/music-provider/types"

afterEach(cleanup)
beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => {}))

type Fields = Record<string, unknown>
const doorway = () => new ArtistIdentity(countingClient())
const artist = (id: string, extra: Partial<Artist> = {}): Artist => ({ id, name: "X", genres: [], imageUrl: null, popularity: 0, ...extra })

/** A world: a user (its tag names the artists so cleanup finds them) and helpers to seed and read artists. */
async function world() {
  const u = await newUser()
  const name = (key: string) => `${u.tag}-${key}`
  const sp = (key: string) => `sp-${u.tag}-${key}`
  const put = async (key: string, extra: Fields = {}) => {
    const { data, error } = await admin.from("artists").insert({ name: name(key), name_lower: name(key).toLowerCase(), ...extra }).select("id").single()
    if (error) throw new Error(error.message)
    return data.id as string
  }
  const rows = async (key: string) => (await admin.from("artists").select("*").eq("name_lower", name(key).toLowerCase())).data ?? []
  const row = async (id: string) => (await admin.from("artists").select("*").eq("id", id).single()).data!
  return { u, name, sp, put, rows, row }
}

describe("ensure by name", () => {
  it("mints a name-only row on a miss, with the seed's metadata", async () => {
    const w = await world()
    const id = await doorway().ensure({ name: w.name("Fresh Band"), genres: ["indie"], popularity: 40 })
    expect(await w.rows("Fresh Band")).toEqual([
      expect.objectContaining({ id, name: w.name("Fresh Band"), name_lower: w.name("fresh band"), genres: ["indie"], popularity: 40, image_url: null, spotify_id: null }),
    ])
  })

  it("treats a null spotifyId the same as absent", async () => {
    const w = await world()
    await doorway().ensure({ spotifyId: null, name: w.name("Nully") })
    expect(await w.rows("Nully")).toHaveLength(1)
  })

  it("reuses an existing row by name, any casing, instead of inserting", async () => {
    const w = await world()
    const id = await w.put("Khruangbin")
    expect(await doorway().ensure({ name: w.name("KHRUANGBIN") })).toBe(id)
    expect(await w.rows("Khruangbin")).toHaveLength(1)
  })

  it("#175 F25: concurrent ensures of case-variants on one instance share ONE mint", async () => {
    const w = await world()
    const identity = doorway()
    const [a, b] = await Promise.all([identity.ensure({ name: w.name("Ghost Band") }), identity.ensure({ name: w.name("ghost band") })])
    const [only] = await w.rows("Ghost Band")
    expect(await w.rows("Ghost Band")).toHaveLength(1)
    expect([a, b]).toEqual([only.id, only.id])
    // Settled: a later ensure reads the row, no new mint.
    expect(await identity.ensure({ name: w.name("GHOST BAND") })).toBe(only.id)
    expect(await w.rows("Ghost Band")).toHaveLength(1)
  })

  // name_lower is not unique (homonyms coexist), so two requests minting one new name at once make two rows: the
  // database keeps both and the pick afterwards is the lowest id. This records that, it is not a promise to keep.
  it("two requests minting one new name at once leave two rows, and later ensures settle on the lowest id", async () => {
    const w = await world()
    kit.before({ table: "artists", method: "POST" }, () => doorway().ensure({ name: w.name("Twin") }))
    await doorway().ensure({ name: w.name("Twin") })
    const rows = await w.rows("Twin")
    expect(rows).toHaveLength(2)
    expect(await doorway().ensure({ name: w.name("Twin") })).toBe(rows.map((r) => r.id as string).sort()[0])
  })

  it("answers null on a read error", async () => {
    const w = await world()
    kit.failing({ table: "artists", method: "GET" })
    expect(await doorway().ensure({ name: w.name("Boom") })).toBeNull()
  })

  it("answers null on an insert error, and stores nothing", async () => {
    const w = await world()
    kit.failing({ table: "artists", method: "POST" })
    expect(await doorway().ensure({ name: w.name("Boom") })).toBeNull()
    expect(await w.rows("Boom")).toHaveLength(0)
  })
})

describe("ensure by Spotify id", () => {
  it("mints by spotify_id and answers a spotifyId -> uuid map", async () => {
    const w = await world()
    const map = await doorway().ensureBySpotifyId([
      { spotifyId: w.sp("A"), name: w.name("Alpha"), genres: ["rock"], popularity: 30, imageUrl: "https://i/a" },
      { spotifyId: w.sp("B"), name: w.name("Beta") },
    ])
    expect(map.size).toBe(2)
    expect(await w.row(map.get(w.sp("A"))!)).toMatchObject({ spotify_id: w.sp("A"), name_lower: w.name("alpha"), genres: ["rock"], popularity: 30, image_url: "https://i/a" })
    expect(await w.row(map.get(w.sp("B"))!)).toMatchObject({ genres: [], popularity: null, image_url: null })
  })

  it("two same-name artists with different spotifyIds get distinct rows", async () => {
    const w = await world()
    const identity = doorway()
    const a = await identity.ensure({ spotifyId: w.sp("FR"), name: w.name("Phoenix") })
    const b = await identity.ensure({ spotifyId: w.sp("US"), name: w.name("Phoenix") })
    expect(a).not.toBe(b)
    expect(await w.rows("Phoenix")).toHaveLength(2)
  })

  it("a spotifyId seed never lands on a same-name row holding another spotify_id", async () => {
    const w = await world()
    const other = await w.put("Phoenix", { spotify_id: w.sp("X"), popularity: 99 })
    const id = await doorway().ensure({ spotifyId: w.sp("Y"), name: w.name("Phoenix") })
    expect(id).not.toBe(other)
    expect((await w.row(other)).spotify_id).toBe(w.sp("X"))
  })

  it("a spotifyId seed doesn't adopt a same-name, spotify-less row either (no merge by name)", async () => {
    const w = await world()
    const bare = await w.put("Phoenix")
    const id = await doorway().ensure({ spotifyId: w.sp("Y"), name: w.name("Phoenix") })
    expect(id).not.toBe(bare)
    expect((await w.row(bare)).spotify_id).toBeNull()
  })

  it("never clobbers an existing row's metadata and maps to its existing id", async () => {
    const w = await world()
    const id = await w.put("Real Name", { spotify_id: w.sp("A"), genres: ["jazz"], popularity: 70 })
    const map = await doorway().ensureBySpotifyId([{ spotifyId: w.sp("A"), name: w.name("PLACEHOLDER") }])
    expect(map.get(w.sp("A"))).toBe(id)
    expect(await w.row(id)).toMatchObject({ name: w.name("Real Name"), genres: ["jazz"], popularity: 70 })
  })

  it("dedupes repeated spotifyIds (first-seen wins) and skips seeds without one", async () => {
    const w = await world()
    const map = await doorway().ensureBySpotifyId([
      { spotifyId: w.sp("A"), name: w.name("First") },
      { spotifyId: w.sp("A"), name: w.name("Second") },
      { spotifyId: "", name: w.name("NoId") },
      { name: w.name("Bare") },
    ])
    expect(map.size).toBe(1)
    expect(await w.rows("First")).toHaveLength(1)
    expect([await w.rows("Second"), await w.rows("NoId"), await w.rows("Bare")]).toEqual([[], [], []])
  })

  it("race: another process mints the same spotifyId just before ours, and both converge on one row", async () => {
    const w = await world()
    let theirs: string | null = null
    kit.before({ table: "artists", method: "POST" }, async () => (theirs = await doorway().ensure({ spotifyId: w.sp("R"), name: w.name("Racer") })))
    const ours = await doorway().ensure({ spotifyId: w.sp("R"), name: w.name("Racer") })
    expect(theirs).toBeTruthy()
    expect(ours).toBe(theirs)
    expect((await admin.from("artists").select("id").eq("spotify_id", w.sp("R"))).data).toHaveLength(1)
  })

  it("the database refuses a second row with a spotify_id that is taken", async () => {
    const w = await world()
    await w.put("Taken", { spotify_id: w.sp("T") })
    const { error } = await admin.from("artists").insert({ name: w.name("Dup"), name_lower: w.name("dup"), spotify_id: w.sp("T") })
    expect(error?.code).toBe("23505")
  })

  it("answers an empty map on a database error", async () => {
    const w = await world()
    kit.failing({ table: "artists" })
    expect((await doorway().ensureBySpotifyId([{ spotifyId: w.sp("A"), name: w.name("A") }])).size).toBe(0)
    expect(await w.rows("A")).toHaveLength(0)
  })
})

describe("batchRead", () => {
  it("a chunk cut at PostgREST's 1000-row cap is read again in halves: a name cut to one row is not taken as settled", async () => {
    const w = await world()
    // Inserted in name order: 60 names x 16 rows + one x 15 (975), then 50 names x 2 and one single. Read whole, the
    // cap keeps 25 pair rows, so the 13th pair name would come back with one of its two rows.
    const heavy = Array.from({ length: 61 }, (_, i) => `a${String(i).padStart(2, "0")}`)
    const pairs = Array.from({ length: 50 }, (_, i) => `z${String(i).padStart(2, "0")}`)
    const rows = [
      ...heavy.flatMap((k, i) => Array.from({ length: i === 60 ? 15 : 16 }, () => k)),
      ...pairs.flatMap((k) => [k, k]),
      "zz-solo",
    ].map((k) => ({ name: w.name(k), name_lower: w.name(k).toLowerCase() }))
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await admin.from("artists").insert(rows.slice(i, i + 500))
      if (error) throw new Error(error.message)
    }
    const out = await doorway().batchRead([...heavy, ...pairs, "zz-solo"].map(w.name))
    // Every other name has two rows or more: ambiguous, so looked up.
    expect([...out.keys()]).toEqual([w.name("zz-solo").toLowerCase()])
  })

  it("answers an empty map on a read error", async () => {
    const w = await world()
    await w.put("Seen")
    kit.failing({ table: "artists", method: "GET" })
    expect((await doorway().batchRead([w.name("Seen")])).size).toBe(0)
  })
})

describe("resolve", () => {
  it("#352: reads back names holding , ( ) quotes and backslashes, so they are not looked up and minted again", async () => {
    const w = await world()
    const odd = ['Say "Hi", (Now)', "Back\\slash, (x)", 'Quote"Only']
    for (const [i, key] of odd.entries()) await w.put(key, { genres: [`g${i}`] })
    await w.put("Plain")
    const lookup = vi.fn(async (name: string) => ({ name }))
    const out = await doorway().resolve([...odd, "Plain"].map(w.name), lookup)
    expect(lookup).not.toHaveBeenCalled()
    expect(out.size).toBe(4)
  })

  it("review 3 defect 4: 200 known non-Latin names are all read back, none looked up again, every request under 16 KB", async () => {
    const w = await world()
    // 12 CJK characters percent-encode to 108 bytes: 200 of them in one request pass the 16 KB the host allows.
    const keys = Array.from({ length: 200 }, (_, i) => `坂本龍一の音楽と夜の静けさ${i}`)
    const { error } = await admin.from("artists").insert(keys.map((k) => ({ name: w.name(k), name_lower: w.name(k).toLowerCase() })))
    if (error) throw new Error(error.message)
    const lookup = vi.fn(async (name: string) => ({ name }))
    const out = await doorway().resolve(keys.map(w.name), lookup)
    expect(lookup).not.toHaveBeenCalled()
    expect(out.size).toBe(200)
    const reads = kit.requests.filter((r) => r.table === "artists" && r.method === "GET" && r.query.includes("name_lower=in."))
    expect(reads.length).toBeGreaterThan(1)
    for (const r of reads) expect(new URLSearchParams(r.query).toString().length).toBeLessThan(12_000)
  })

  it("mints on a miss when the lookup confirms the artist", async () => {
    const w = await world()
    const out = await doorway().resolve([w.name("New Band")], async (name) => ({ name, genres: ["rock"], popularity: 12 }))
    const a = out.get(w.name("New Band"))!
    expect(a).toMatchObject({ spotifyId: null, name: w.name("New Band"), genres: ["rock"], popularity: 12 })
    expect((await w.rows("New Band")).map((r) => r.id)).toEqual([a.id])
  })

  it("leaves a name out, and mints nothing, when the lookup finds nothing or throws", async () => {
    const w = await world()
    const out = await doorway().resolve([w.name("Nope"), w.name("Boom")], async (name) => {
      if (name === w.name("Boom")) throw new Error("getInfo 500")
      return null
    })
    expect(out.size).toBe(0)
    expect([await w.rows("Nope"), await w.rows("Boom")]).toEqual([[], []])
  })
})

describe("write: fill-only metadata patch", () => {
  const write = async (w: Awaited<ReturnType<typeof world>>, key: string, a: Partial<Artist>, id: string) => doorway().write(w.name(key), artist(id, a))

  it("fills metadata on the uuid row without touching name, name_lower or spotify_id", async () => {
    const w = await world()
    const id = await w.put("Real", { spotify_id: w.sp("1") })
    await write(w, "Real", { name: "Other", spotifyId: "spZ", genres: ["dub"], popularity: 44, imageUrl: "https://i/1" }, id)
    expect(await w.row(id)).toMatchObject({ name: w.name("Real"), name_lower: w.name("real"), spotify_id: w.sp("1"), genres: ["dub"], popularity: 44, image_url: "https://i/1" })
  })

  it("never blanks richer fields: empty genres, zero popularity and a null image aren't written", async () => {
    const w = await world()
    const id = await w.put("Rich", { genres: ["jazz"], popularity: 70, image_url: "https://i/r" })
    await write(w, "Rich", {}, id)
    expect(await w.row(id)).toMatchObject({ genres: ["jazz"], popularity: 70, image_url: "https://i/r" })
  })

  it("#175 F24: never overwrites an existing value, even with a non-empty one", async () => {
    const w = await world()
    const id = await w.put("Homonym", { genres: ["jazz"], popularity: 70, image_url: "https://i/r" })
    await write(w, "Homonym", { genres: ["noise"], popularity: 5, imageUrl: "https://i/other" }, id)
    expect(await w.row(id)).toMatchObject({ genres: ["jazz"], popularity: 70, image_url: "https://i/r" })
  })

  it("#175 F24: fills only the empty fields (genres [], null popularity, null image)", async () => {
    const w = await world()
    const half = await w.put("Half", { genres: [], popularity: 33, image_url: null })
    await write(w, "Half", { genres: ["dub"], popularity: 90, imageUrl: "https://i/h" }, half)
    expect(await w.row(half)).toMatchObject({ genres: ["dub"], popularity: 33, image_url: "https://i/h" })
  })

  it("#175 R2: popularity 0 counts as empty and gets filled; a value above 0 never does", async () => {
    const w = await world()
    const zero = await w.put("Zero", { popularity: 0 })
    const low = await w.put("Low", { popularity: 3 })
    await write(w, "Zero", { popularity: 40 }, zero)
    await write(w, "Low", { popularity: 40 }, low)
    expect([(await w.row(zero)).popularity, (await w.row(low)).popularity]).toEqual([40, 3])
  })

  it("skips an artist without a minted uuid: no request at all, nothing inserted", async () => {
    const w = await world()
    kit.clearCounts()
    await write(w, "A", { spotifyId: w.sp("A"), genres: ["x"] }, "not-a-uuid")
    expect(kit.counts("artists")).toEqual({}) // the count is the promise
    expect(await w.rows("A")).toHaveLength(0)
  })

  it("after ensure() the write reuses the row it landed on: one UPDATE and no SELECT; a fresh mint with nothing to fill makes no request", async () => {
    const w = await world()
    await w.put("Known", { popularity: null })
    const identity = doorway()
    const id = (await identity.ensure({ name: w.name("Known") }))!
    kit.clearCounts()
    await identity.write(w.name("Known"), artist(id, { popularity: 25 }))
    expect(kit.counts("artists")).toEqual({ "artists PATCH": 1 }) // the count is the promise
    expect((await w.row(id)).popularity).toBe(25)
    const minted = (await identity.ensure({ name: w.name("Brand New"), genres: ["x"], popularity: 12 }))!
    kit.clearCounts()
    await identity.write(w.name("Brand New"), artist(minted, { genres: ["x"], popularity: 12 }))
    expect(kit.counts("artists")).toEqual({})
  })

  it("hands the input back when the update fails, and the row stays as it was", async () => {
    const w = await world()
    const id = await w.put("Stay", { popularity: null })
    kit.failing({ table: "artists" })
    const a = artist(id, { popularity: 44 })
    await expect(doorway().write(w.name("Stay"), a)).resolves.toBe(a)
    expect((await w.row(id)).popularity).toBeNull()
  })
})

