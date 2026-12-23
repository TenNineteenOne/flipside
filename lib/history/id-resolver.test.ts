import { describe, it, expect, beforeEach, vi } from "vitest"

// ── Mock the Last.fm enrichment (getInfo) ────────────────────────────────────
// resolveUnresolvedArtistIds confirms an artist exists via lastfm.artistInfo
// (cached Last.fm getInfo). Mock it to drive the cache-miss / ambiguous branch:
//   found ({genres, popularity}) → mints by name → artist_id
//   null                         → genuine not-found → unresolved
const artistInfo = vi.fn()
const prefetch = vi.fn(async (..._a: unknown[]) => {})
vi.mock("@/lib/lastfm", () => ({
  lastfm: { artistInfo: (...args: unknown[]) => artistInfo(...args), prefetch: (...a: unknown[]) => prefetch(...a) },
}))

import { resolveUnresolvedArtistIds } from "./id-resolver"
import { parsePostgrestList } from "@/lib/recommendation/__fixtures__/fake-supabase"

// ── In-memory listened_artists + artists fake ────────────────────────────────

interface ListenedRow {
  id: string
  user_id: string
  artist_id: string | null
  spotify_artist_id: string | null
  lastfm_artist_name: string | null
  play_count: number
  last_seen_at: string
  id_resolution_attempted_at: string | null
}

interface ArtistRow {
  id: string
  spotify_id: string | null
  name: string
  name_lower: string
  genres?: string[]
  popularity?: number | null
  image_url?: string | null
}

/**
 * A small chainable Supabase fake covering exactly the query shapes the
 * id-resolver uses against `listened_artists` and `artists`.
 */
function makeSupabase(listened: ListenedRow[], artists: ArtistRow[]) {
  let artistSeq = 0

  // ── artists table ──
  function artistsTable() {
    return {
      // ArtistIdentity.ensureBySpotifyId upsert(rows, {onConflict, ignoreDuplicates})
      async upsert(rows: ArtistRow[]) {
        for (const r of rows) {
          const existing = artists.find((x) => x.spotify_id === r.spotify_id)
          if (existing) continue // ignoreDuplicates
          artists.push({ ...r, id: `artist-uuid-${++artistSeq}` })
        }
        return { error: null }
      },
      // ArtistIdentity by-name insert(): name-only mint (no spotify_id).
      insert(row: Partial<ArtistRow>) {
        return {
          select(_c: string) {
            return {
              async single() {
                const minted: ArtistRow = {
                  id: `artist-uuid-${++artistSeq}`,
                  spotify_id: row.spotify_id ?? null,
                  name: row.name ?? "",
                  name_lower: row.name_lower ?? (row.name ?? "").toLowerCase(),
                  genres: row.genres ?? [],
                  popularity: row.popularity ?? null,
                  image_url: row.image_url ?? null,
                }
                artists.push(minted)
                return { data: { id: minted.id }, error: null }
              },
            }
          },
        }
      },
      select(_cols: string) {
        return {
          // ensureBySpotifyId read-back: .in("spotify_id", chunk)
          // resolver table-hit read: .in("name_lower", nameLowers)
          async in(column: string, values: string[]) {
            const data = artists
              .filter((x) => values.includes((x as unknown as Record<string, unknown>)[column] as string))
              .map((x) => ({
                id: x.id,
                spotify_id: x.spotify_id,
                name: x.name,
                name_lower: x.name_lower,
              }))
            return { data, error: null }
          },
          // The same read for names, as `inChunks` (lib/supabase/list-read.ts) writes the list, parsed the way PostgREST does.
          filter(column: string, _op: "in", list: string) {
            return this.in(column, parsePostgrestList(list) ?? [])
          },
          // by-name read: .eq("name_lower", v).order("id").limit(20)
          eq(column: string, value: string) {
            return {
              order(orderCol: string, o: { ascending: boolean }) {
                return {
                  async limit(_n: number) {
                    const data = artists
                      .filter((x) => (x as unknown as Record<string, unknown>)[column] === value)
                      .map((x) => ({ id: x.id, spotify_id: x.spotify_id, popularity: x.popularity ?? null }))
                      .sort((a, b) => {
                        const av = (a as unknown as Record<string, unknown>)[orderCol] as string
                        const bv = (b as unknown as Record<string, unknown>)[orderCol] as string
                        const cmp = av < bv ? -1 : av > bv ? 1 : 0
                        return o.ascending ? cmp : -cmp
                      })
                    return { data, error: null }
                  },
                }
              },
            }
          },
        }
      },
    }
  }

  // ── listened_artists table ──
  function listenedTable() {
    return {
      select(cols: string) {
        const builder = {
          _userId: undefined as string | undefined,
          _eqId: undefined as string | undefined,
          _eqArtistId: undefined as string | undefined,
          eq(col: string, val: string) {
            if (col === "user_id") this._userId = val
            if (col === "id") this._eqId = val
            if (col === "artist_id") this._eqArtistId = val
            return this
          },
          is() {
            return this
          },
          not() {
            return this
          },
          or() {
            const data = listened.filter(
              (r) =>
                r.user_id === this._userId &&
                r.artist_id === null &&
                r.lastfm_artist_name !== null &&
                r.spotify_artist_id === null
            )
            return {
              order: (col: "play_count", o: { ascending: boolean }) => ({
                limit: async (n: number) => ({
                  data: [...data]
                    .sort((x, y) => (o.ascending ? x[col] - y[col] : y[col] - x[col]))
                    .slice(0, n)
                    .map((r) => ({ id: r.id, lastfm_artist_name: r.lastfm_artist_name })),
                  error: null,
                }),
              }),
            }
          },
          async maybeSingle() {
            const found = listened.find(
              (r) =>
                (this._eqId === undefined || r.id === this._eqId) &&
                (this._userId === undefined || r.user_id === this._userId) &&
                (this._eqArtistId === undefined || r.artist_id === this._eqArtistId)
            )
            if (!found) return { data: null, error: null }
            if (cols.includes("last_seen_at")) {
              return { data: { id: found.id, play_count: found.play_count, last_seen_at: found.last_seen_at, lastfm_artist_name: found.lastfm_artist_name }, error: null }
            }
            return { data: found, error: null }
          },
        }
        return builder
      },
      update(patch: Partial<ListenedRow>) {
        return {
          eq(_col: string, id: string) {
            const apply = (when: (r: ListenedRow) => boolean) => {
              const target = listened.find((r) => r.id === id)
              if (!target || !when(target)) return { error: null }
              // Simulate the (user_id, artist_id) partial-unique constraint.
              if (patch.artist_id != null) {
                const clash = listened.find(
                  (r) => r.id !== id && r.user_id === target.user_id && r.artist_id === patch.artist_id
                )
                if (clash) return { error: { code: "23505", message: "duplicate" } }
              }
              Object.assign(target, patch)
              return { error: null }
            }
            // Lazy, as a PostgREST builder is: `.lt()` may still narrow the update.
            const run = (when: (r: ListenedRow) => boolean) => ({
              then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve().then(() => apply(when)).then(res, rej),
            })
            return {
              ...run(() => true),
              lt: (col: "play_count" | "last_seen_at", v: number | string) => run((r) => r[col] < v),
              is: (col: "lastfm_artist_name", v: null) => run((r) => r[col] === v),
            }
          },
        }
      },
      delete() {
        return {
          eq(_col: string, id: string) {
            const idx = listened.findIndex((r) => r.id === id)
            if (idx >= 0) listened.splice(idx, 1)
            return Promise.resolve({ error: null })
          },
        }
      },
    }
  }

  const client = {
    from(table: string) {
      if (table === "artists") return artistsTable()
      if (table === "listened_artists") return listenedTable()
      throw new Error(`unexpected table ${table}`)
    },
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return client as any
}

const baseRow = (over: Partial<ListenedRow>): ListenedRow => ({
  id: "row-1",
  user_id: "user-1",
  artist_id: null,
  spotify_artist_id: null,
  lastfm_artist_name: "Radiohead",
  play_count: 3,
  last_seen_at: "2026-01-01T00:00:00.000Z",
  id_resolution_attempted_at: null,
  ...over,
})

beforeEach(() => {
  artistInfo.mockReset()
  prefetch.mockClear()
})

describe("resolveUnresolvedArtistIds — tight unresolved filter", () => {
  it("skips rows that already carry a legacy spotify_artist_id", async () => {
    const listened = [baseRow({ spotify_artist_id: "sp-legacy" })]
    const supabase = makeSupabase(listened, [])
    await resolveUnresolvedArtistIds({ supabase, userId: "user-1" })
    expect(artistInfo).not.toHaveBeenCalled()
    expect(listened[0].artist_id).toBeNull()
  })

  it("skips rows that already have an artist_id", async () => {
    const listened = [baseRow({ artist_id: "artist-uuid-existing" })]
    const supabase = makeSupabase(listened, [])
    await resolveUnresolvedArtistIds({ supabase, userId: "user-1" })
    expect(artistInfo).not.toHaveBeenCalled()
  })

  it("looks up the 500 most played; the rest wait for the next pull", async () => {
    artistInfo.mockResolvedValue(null)
    const listened = Array.from({ length: 501 }, (_, i) => baseRow({ id: `row-${i}`, lastfm_artist_name: `A${i}`, play_count: i }))
    await resolveUnresolvedArtistIds({ supabase: makeSupabase(listened, []), userId: "user-1" })
    expect(listened.filter((r) => r.id_resolution_attempted_at === null).map((r) => r.id)).toEqual(["row-0"])
  })
})

describe("resolveUnresolvedArtistIds — artists table hit", () => {
  it("uses the uuid directly when exactly one artists row matches the name", async () => {
    const listened = [baseRow({})]
    const artists: ArtistRow[] = [
      { id: "artist-uuid-7", spotify_id: "sp-7", name: "Radiohead", name_lower: "radiohead" },
    ]
    const supabase = makeSupabase(listened, artists)
    await resolveUnresolvedArtistIds({ supabase, userId: "user-1" })
    expect(artistInfo).not.toHaveBeenCalled()
    expect(listened[0].artist_id).toBe("artist-uuid-7")
    expect(listened[0].id_resolution_attempted_at).not.toBeNull()
  })

  it("Option B: ambiguous name (>1 row) skips the hit and falls through to mint-by-name", async () => {
    const listened = [baseRow({})]
    const artists: ArtistRow[] = [
      { id: "artist-uuid-a", spotify_id: "sp-a", name: "Radiohead", name_lower: "radiohead" },
      { id: "artist-uuid-b", spotify_id: "sp-b", name: "Radiohead", name_lower: "radiohead" },
    ]
    // getInfo confirms the artist exists → the doorway lands on the stable by-name row
    // existing row (spotify_id NOT NULL first) rather than minting a duplicate.
    artistInfo.mockResolvedValue({ genres: ["rock"], popularity: 80 })
    const supabase = makeSupabase(listened, artists)
    await resolveUnresolvedArtistIds({ supabase, userId: "user-1" })
    expect(artistInfo).toHaveBeenCalledOnce()
    // reused an existing same-name row; no fresh mint
    expect(["artist-uuid-a", "artist-uuid-b"]).toContain(listened[0].artist_id)
  })
})

describe("resolveUnresolvedArtistIds — getInfo confirm + mint-by-name", () => {
  it("mints a uuid via the doorway when getInfo confirms the artist", async () => {
    const listened = [baseRow({})]
    artistInfo.mockResolvedValue({ genres: ["rock"], popularity: 90 })
    const artists: ArtistRow[] = []
    const supabase = makeSupabase(listened, artists)
    await resolveUnresolvedArtistIds({ supabase, userId: "user-1" })
    expect(listened[0].artist_id).toBe("artist-uuid-1")
    // minted a name-only row (no spotify_id — backfilled later by #159)
    expect(artists).toHaveLength(1)
    expect(artists[0].spotify_id).toBeNull()
    expect(artists[0].name).toBe("Radiohead")
  })

  it("an untrimmed stored name resolves to the trimmed artist, minting no second row", async () => {
    const listened = [baseRow({ lastfm_artist_name: "Radiohead " })]
    const artists: ArtistRow[] = [{ id: "artist-uuid-7", spotify_id: null, name: "Radiohead", name_lower: "radiohead" }]
    artistInfo.mockResolvedValue({ genres: ["rock"], popularity: 90 })
    await resolveUnresolvedArtistIds({ supabase: makeSupabase(listened, artists), userId: "user-1" })
    expect(listened[0].artist_id).toBe("artist-uuid-7")
    expect(artists).toHaveLength(1)
  })

  it("leaves artist_id null + only bumps timestamp when getInfo returns null (not found)", async () => {
    const listened = [baseRow({ lastfm_artist_name: "Radiohead" })]
    artistInfo.mockResolvedValue(null)
    const supabase = makeSupabase(listened, [])
    await resolveUnresolvedArtistIds({ supabase, userId: "user-1" })
    expect(listened[0].artist_id).toBeNull()
    expect(listened[0].id_resolution_attempted_at).not.toBeNull()
    expect(listened[0].spotify_artist_id).toBeNull()
  })

  it("never throws: getInfo rejecting only bumps timestamp, leaves artist_id null", async () => {
    const listened = [baseRow({})]
    artistInfo.mockRejectedValue(new Error("lastfm getInfo 500"))
    const supabase = makeSupabase(listened, [])
    await resolveUnresolvedArtistIds({ supabase, userId: "user-1" })
    expect(listened[0].artist_id).toBeNull()
    expect(listened[0].id_resolution_attempted_at).not.toBeNull()
  })
})

describe("resolveUnresolvedArtistIds — failed lookups are retried soon (#284)", () => {
  const ageDays = (r: ListenedRow) => (Date.now() - new Date(r.id_resolution_attempted_at!).getTime()) / 86_400_000

  it("a failed getInfo is stamped to come due in a day; a genuine not-found waits the full week", async () => {
    const listened = [baseRow({ id: "failed", lastfm_artist_name: "Down" }), baseRow({ id: "gone", lastfm_artist_name: "Gone" })]
    artistInfo.mockImplementation(async (name: string) => {
      if (name === "Down") throw new Error("lastfm getInfo 500")
      return null
    })
    await resolveUnresolvedArtistIds({ supabase: makeSupabase(listened, []), userId: "user-1" })
    expect(artistInfo).toHaveBeenCalledWith("Down")
    expect(ageDays(listened[0])).toBeGreaterThan(5.9) // retried after 7 - 6 = 1 more day
    expect(ageDays(listened[1])).toBeLessThan(0.1)
  })
})

describe("resolveUnresolvedArtistIds — a failed mint is retried soon too (#284)", () => {
  it("Last.fm confirmed the name but the database could not save the artist: stamped for one more day, not seven", async () => {
    const listened = [baseRow({})]
    artistInfo.mockResolvedValue({ genres: ["rock"], popularity: 90 })
    const supabase = makeSupabase(listened, [])
    const from = supabase.from.bind(supabase)
    supabase.from = (table: string) => {
      const t = from(table)
      if (table === "artists") t.insert = () => ({ select: () => ({ single: async () => ({ data: null, error: { message: "db down" } }) }) })
      return t
    }
    await resolveUnresolvedArtistIds({ supabase, userId: "user-1" })
    expect(listened[0].artist_id).toBeNull()
    expect((Date.now() - new Date(listened[0].id_resolution_attempted_at!).getTime()) / 86_400_000).toBeGreaterThan(5.9)
  })
})

describe("resolveUnresolvedArtistIds — read-ahead (#352)", () => {
  it("reads the batch's getInfo cache rows in one go before the lookups", async () => {
    artistInfo.mockResolvedValue(null)
    const listened = [baseRow({ id: "a", lastfm_artist_name: "Alpha" }), baseRow({ id: "b", lastfm_artist_name: "Beta" })]
    await resolveUnresolvedArtistIds({ supabase: makeSupabase(listened, []), userId: "user-1" })
    expect(prefetch).toHaveBeenCalledTimes(1)
    expect(prefetch).toHaveBeenCalledWith("getInfo", ["Alpha", "Beta"])
    expect(prefetch.mock.invocationCallOrder[0]).toBeLessThan(artistInfo.mock.invocationCallOrder[0])
  })
})

describe("resolveUnresolvedArtistIds — 23505 merge path on artist_id", () => {
  it("merges into the existing row (higher play_count, not the sum) and deletes the orphan", async () => {
    const orphan = baseRow({ id: "orphan", play_count: 40, lastfm_artist_name: "Radiohead" })
    const target = baseRow({
      id: "target",
      artist_id: "artist-uuid-9",
      lastfm_artist_name: null,
      play_count: 10,
      last_seen_at: "2026-02-01T00:00:00.000Z",
    })
    const listened = [orphan, target]
    const artists: ArtistRow[] = [
      { id: "artist-uuid-9", spotify_id: "sp-9", name: "Radiohead", name_lower: "radiohead" },
    ]
    const supabase = makeSupabase(listened, artists)
    await resolveUnresolvedArtistIds({ supabase, userId: "user-1" })

    // orphan deleted, target merged
    expect(listened.find((r) => r.id === "orphan")).toBeUndefined()
    const merged = listened.find((r) => r.id === "target")!
    expect(merged.play_count).toBe(40) // both rows count the same plays (#215): max, never 50
    expect(merged.last_seen_at).toBe("2026-02-01T00:00:00.000Z")
    expect(merged.lastfm_artist_name).toBe("Radiohead") // a nameless survivor is named, so the next pull finds it (#352)
  })

  it("a survivor that already has a name keeps it", async () => {
    const orphan = baseRow({ id: "orphan", play_count: 5, lastfm_artist_name: "Radiohead" })
    const target = baseRow({ id: "target", artist_id: "artist-uuid-9", lastfm_artist_name: "radiohead (old spelling)", play_count: 10 })
    const listened = [orphan, target]
    const artists: ArtistRow[] = [{ id: "artist-uuid-9", spotify_id: "sp-9", name: "Radiohead", name_lower: "radiohead" }]
    await resolveUnresolvedArtistIds({ supabase: makeSupabase(listened, artists), userId: "user-1" })
    expect(listened.find((r) => r.id === "target")!.lastfm_artist_name).toBe("radiohead (old spelling)")
  })

  it("merge-miss safeguard: 23505 with no findable target leaves the orphan in place", async () => {
    // The update reports 23505 but the target row can't be located by artist_id
    // (gap edge). Build a fake where update always 23505s but the target lookup
    // returns nothing.
    const orphan = baseRow({ id: "orphan", lastfm_artist_name: "Radiohead" })
    const listened = [orphan]
    const artists: ArtistRow[] = [
      { id: "artist-uuid-5", spotify_id: "sp-5", name: "Radiohead", name_lower: "radiohead" },
    ]
    const supabase = makeSupabase(listened, artists)
    // Patch update to always return 23505 so the merge branch runs, but no
    // target row exists with that artist_id → merge-miss.
    const origFrom = supabase.from.bind(supabase)
    supabase.from = (table: string) => {
      const t = origFrom(table)
      if (table === "listened_artists") {
        const origUpdate = t.update.bind(t)
        t.update = (patch: Partial<ListenedRow>) => {
          if (patch.artist_id != null) {
            return { eq: () => Promise.resolve({ error: { code: "23505", message: "dup" } }) }
          }
          return origUpdate(patch)
        }
      }
      return t
    }
    await resolveUnresolvedArtistIds({ supabase, userId: "user-1" })
    // orphan still present (not deleted), artist_id still null
    const still = listened.find((r) => r.id === "orphan")!
    expect(still).toBeDefined()
    expect(still.artist_id).toBeNull()
  })
})

describe("resolveUnresolvedArtistIds — #175 F5/F23 failure paths", () => {
  it("F5: a failed mint logs mint-failed and leaves the row unresolved", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    const listened = [baseRow({})]
    artistInfo.mockResolvedValue({ genres: ["rock"], popularity: 90 })
    const supabase = makeSupabase(listened, [])
    const origFrom = supabase.from.bind(supabase)
    supabase.from = (table: string) => {
      const t = origFrom(table)
      if (table === "artists") {
        t.insert = () => ({ select: () => ({ single: async () => ({ data: null, error: { message: "boom" } }) }) })
      }
      return t
    }
    await resolveUnresolvedArtistIds({ supabase, userId: "user-1" })
    expect(listened[0].artist_id).toBeNull()
    expect(listened[0].id_resolution_attempted_at).not.toBeNull()
    expect(log.mock.calls.some((c) => String(c[0]).includes('mint-failed name="Radiohead" → unresolved'))).toBe(true)
    log.mockRestore()
  })

  it("F5: a throwing getInfo logs the getInfo/mint threw line", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {})
    const listened = [baseRow({})]
    artistInfo.mockRejectedValue(new Error("lastfm 500"))
    await resolveUnresolvedArtistIds({ supabase: makeSupabase(listened, []), userId: "user-1" })
    expect(err.mock.calls.some((c) => String(c[0]).includes('getInfo/mint threw for "Radiohead"'))).toBe(true)
    err.mockRestore()
  })

  it("F23: merge update error keeps the orphan (plays not lost) and leaves the target untouched", async () => {
    const orphan = baseRow({ id: "orphan", play_count: 4 })
    const target = baseRow({ id: "target", artist_id: "artist-uuid-9", lastfm_artist_name: null, play_count: 10 })
    const listened = [orphan, target]
    const artists: ArtistRow[] = [
      { id: "artist-uuid-9", spotify_id: "sp-9", name: "Radiohead", name_lower: "radiohead" },
    ]
    const supabase = makeSupabase(listened, artists)
    const origFrom = supabase.from.bind(supabase)
    supabase.from = (table: string) => {
      const t = origFrom(table)
      if (table === "listened_artists") {
        const origUpdate = t.update.bind(t)
        t.update = (patch: Partial<ListenedRow>) =>
          patch.artist_id == null // a merge write, not the resolve's own update
            ? { eq: () => { const failed = Promise.resolve({ error: { code: "XX000", message: "merge failed" } }); return Object.assign(failed, { lt: () => failed, is: () => failed }) } }
            : origUpdate(patch)
      }
      return t
    }
    await resolveUnresolvedArtistIds({ supabase, userId: "user-1" })
    expect(listened.find((r) => r.id === "orphan")?.play_count).toBe(4)
    expect(listened.find((r) => r.id === "target")?.play_count).toBe(10)
  })
})
