import { describe, it, expect, beforeEach, vi } from "vitest"
import { ArtistIdentity, type ArtistsClient } from "."
import { createFakeSupabase, parsePostgrestList, type Row } from "@/lib/recommendation/__fixtures__/fake-supabase"
import type { Artist } from "@/lib/music-provider/types"

// Doorway suite: every test goes through the ArtistIdentity interface against
// the shared in-memory Supabase fake.

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

function row(id: string, name: string, extra: Partial<Row> = {}): Row {
  return {
    id,
    spotify_id: null,
    name,
    name_lower: name.toLowerCase(),
    genres: [],
    popularity: null,
    image_url: null,
    ...extra,
  }
}

/** Fake + a spy on `.from()` / `.in()` so tests can count reads. */
function setup(rows: Row[] = []) {
  const fake = createFakeSupabase({ artists: rows })
  const froms: string[] = []
  const inSizes: number[] = []
  const client: ArtistsClient = {
    from: ((t: string) => {
      froms.push(t)
      const q = fake.client.from(t)
      const origIn = q.in
      q.in = (c: string, v: unknown[]) => {
        inSizes.push(v.length)
        return origIn(c, v)
      }
      const origFilter = q.filter
      q.filter = (c: string, op: string, v: string) => {
        inSizes.push(parsePostgrestList(v)?.length ?? -1)
        return origFilter(c, op, v)
      }
      return q
    }) as ArtistsClient["from"],
  }
  return { identity: new ArtistIdentity(client), tables: fake.tables, froms, inSizes }
}

/** A client whose every query resolves to `{ error }` (or rejects when `throws`). */
function failingClient(message: string, throws = false): ArtistsClient {
  const settle = () =>
    throws ? Promise.reject(new Error(message)) : Promise.resolve({ data: null, error: { message } })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const q: any = new Proxy(
    {},
    {
      get: (_t, prop) =>
        prop === "then"
          ? (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => settle().then(res, rej)
          : () => q,
    },
  )
  return { from: (() => q) as unknown as ArtistsClient["from"] }
}

function artist(id: string, extra: Partial<Artist> = {}): Artist {
  return { id, name: "X", genres: [], imageUrl: null, popularity: 0, ...extra }
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {})
})

// A client that throws (not one that answers with an error: the database checks cover those).
describe("never throws when the client does", () => {
  it("degrades: empty map, null, hands the input back", async () => {
    const dead = () => new ArtistIdentity(failingClient("boom", true))
    expect((await dead().batchRead(["A"])).size).toBe(0)
    expect(await dead().ensure({ name: "Boom" })).toBeNull()
    expect(await dead().ensure({ spotifyId: "spA", name: "A" })).toBeNull()
    expect((await dead().ensureBySpotifyId([{ spotifyId: "spA", name: "A" }])).size).toBe(0)
    const a = artist(U(1), { genres: ["g"] })
    await expect(dead().write("A", a)).resolves.toBe(a)
  })
})

describe("batchRead — exact hits", () => {
  it("returns an empty map for empty input", async () => {
    const { identity, froms } = setup()
    expect((await identity.batchRead([])).size).toBe(0)
    expect(froms).toHaveLength(0)
  })

  it("maps a single matching row to an Artist (uuid identity, spotifyId attribute)", async () => {
    const { identity } = setup([
      row(U(1), "Khruangbin", { spotify_id: "sp1", genres: ["psych"], popularity: 61, image_url: "https://i/x.jpg" }),
    ])
    const out = await identity.batchRead(["Khruangbin"])
    expect(out.get("khruangbin")).toEqual({
      id: U(1),
      spotifyId: "sp1",
      name: "Khruangbin",
      genres: ["psych"],
      imageUrl: "https://i/x.jpg",
      popularity: 61,
    })
  })

  it("defaults null genres/popularity to []/0", async () => {
    const { identity } = setup([row(U(1), "A", { genres: null, popularity: null })])
    const a = (await identity.batchRead(["A"])).get("a")!
    expect(a.genres).toEqual([])
    expect(a.popularity).toBe(0)
  })

  it("is case-insensitive on the DB key and returns partial hits for mixed input", async () => {
    const { identity } = setup([row(U(1), "Radiohead")])
    const out = await identity.batchRead(["RADIOHEAD", "Unknown"])
    expect(out.get("radiohead")?.id).toBe(U(1))
    expect(out.has("unknown")).toBe(false)
  })

  it("omits an ambiguous name (>1 row) so the caller runs its lookup", async () => {
    const { identity } = setup([row(U(1), "Phoenix"), row(U(2), "Phoenix")])
    expect((await identity.batchRead(["Phoenix"])).has("phoenix")).toBe(false)
  })

  it("chunks .in() lists at IN_CHUNK (200) so a big batch can't trip the URL limit", async () => {
    const { identity, inSizes } = setup()
    await identity.batchRead(Array.from({ length: 1201 }, (_, i) => `n${i}`))
    expect(inSizes).toEqual([200, 200, 200, 200, 200, 200, 1])
  })
})

describe("ensure — rule 2: a bare name reuses the one stable row", () => {
  it("ambiguous name → deterministic pick: spotify_id NOT NULL first, then popularity desc", async () => {
    const { identity } = setup([
      row(U(1), "Dup", { popularity: 90 }),
      row(U(2), "Dup", { spotify_id: "spA", popularity: 10 }),
      row(U(3), "Dup", { spotify_id: "spB", popularity: 50 }),
    ])
    expect(await identity.ensure({ name: "Dup" })).toBe(U(3))
  })

  it("breaks metadata ties by lowest id regardless of row order (#161)", async () => {
    const a = await setup([row(U(2), "Teethe"), row(U(1), "Teethe"), row(U(3), "Teethe")]).identity.ensure({ name: "Teethe" })
    const b = await setup([row(U(3), "Teethe"), row(U(2), "Teethe"), row(U(1), "Teethe")]).identity.ensure({ name: "Teethe" })
    expect(a).toBe(U(1))
    expect(b).toBe(U(1))
  })

  it("an ambiguous name is read once: ensure() reuses batchRead's rows", async () => {
    const { identity, froms } = setup([row(U(1), "Phoenix"), row(U(2), "Phoenix", { spotify_id: "sp" })])
    await identity.batchRead(["Phoenix"])
    const reads = froms.length
    expect(await identity.ensure({ name: "Phoenix" })).toBe(U(2))
    expect(froms.length).toBe(reads)
  })
})

describe("resolve — names in, Map<inputName, Artist> out", () => {
  it("serves an unambiguous name from the table without calling the lookup", async () => {
    const { identity } = setup([row(U(1), "Radiohead", { spotify_id: "sp7" })])
    const lookup = vi.fn()
    const out = await identity.resolve(["RadioHead"], lookup)
    expect(out.get("RadioHead")?.id).toBe(U(1))
    expect(lookup).not.toHaveBeenCalled()
  })

  it("the lookups of one call run side by side, not one name at a time (#352)", async () => {
    const { identity } = setup([])
    let inFlight = 0
    let peak = 0
    const lookup = async (name: string) => {
      peak = Math.max(peak, ++inFlight)
      await new Promise((r) => setTimeout(r, 5))
      inFlight--
      return { name }
    }
    const out = await identity.resolve(["A One", "B Two", "C Three", "D Four"], lookup)
    expect(peak).toBe(4)
    expect([...out.keys()]).toEqual(["A One", "B Two", "C Three", "D Four"])
  })

  it("ambiguous name without evidence → the lookup runs, then the deterministic pick", async () => {
    const { identity, tables } = setup([row(U(1), "Phoenix"), row(U(2), "Phoenix", { spotify_id: "spX" })])
    const lookup = vi.fn(async (name: string) => ({ name }))
    const out = await identity.resolve(["Phoenix"], lookup)
    expect(lookup).toHaveBeenCalledOnce()
    expect(out.get("Phoenix")?.id).toBe(U(2))
    expect(tables.artists).toHaveLength(2)
  })

  it("ambiguous name WITH evidence (spotifyId) → resolves by spotify_id, not the pick", async () => {
    const { identity } = setup([
      row(U(1), "Phoenix", { spotify_id: "spX", popularity: 90 }),
      row(U(2), "Phoenix", { spotify_id: "spY", popularity: 10 }),
    ])
    const out = await identity.resolve(["Phoenix"], async (name) => ({ name, spotifyId: "spY" }))
    expect(out.get("Phoenix")?.id).toBe(U(2))
  })
})

describe("write — fill-only metadata patch", () => {
  it("#175 F-F: a bare name landing on a homonym's Spotify row returns that row's spotify_id and popularity", async () => {
    const { identity } = setup([
      row(U(1), "Homonym", { spotify_id: "spH", popularity: 62 }),
      row(U(2), "Homonym", { popularity: null }),
    ])
    await identity.batchRead(["Homonym"]) // ambiguous → lookup → ensure
    const id = (await identity.ensure({ name: "Homonym", popularity: 9 }))!
    expect(id).toBe(U(1))
    const out = await identity.write("Homonym", artist(id, { name: "Homonym", spotifyId: null, popularity: 9 }))
    expect(out.spotifyId).toBe("spH")
    expect(out.popularity).toBe(62)
    // A row without popularity keeps the incoming value.
    const { identity: id2 } = setup([row(U(3), "Solo", { popularity: null })])
    const solo = (await id2.ensure({ name: "Solo" }))!
    expect((await id2.write("Solo", artist(solo, { popularity: 7 }))).popularity).toBe(7)
  })
})
