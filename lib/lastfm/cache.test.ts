import { describe, it, expect, vi } from "vitest"
import {
  cachedArtistEnrichment,
  cachedArtistSearch,
  cachedSimilarArtistNames,
  cachedTagArtistNames,
  prefetchCacheRows,
  type CacheStore,
} from "./cache"
import type { ArtistEnrichment } from "./types"

// Stands in for the default Supabase store, with the column rule of migration 0029.
const table = vi.hoisted(() => ({ rows: new Map<string, unknown>(), refuse: false }))
vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: () => ({
    from: () => {
      const where: string[] = []
      const query = {
        select: () => query,
        eq: (_col: string, value: string) => (where.push(value), query),
        maybeSingle: async () => ({ data: table.rows.get(where.join(":")) ?? null, error: null }),
        upsert: async (row: { kind: string; key: string; payload: unknown }) => {
          if (table.refuse || row.payload === null) return { error: { code: "23502", message: "not-null violation" } }
          table.rows.set(`${row.kind}:${row.key}`, row)
          return { error: null }
        },
      }
      return query
    },
  }),
}))

describe("the default Supabase store", () => {
  it('remembers "not found" despite payload being NOT NULL', async () => {
    const fetchFn = vi.fn(async () => null)
    expect(await cachedArtistEnrichment("db-unknown-1", fetchFn)).toBeNull()
    expect(await cachedArtistEnrichment("db-unknown-1", fetchFn)).toBeNull()
    expect(fetchFn).toHaveBeenCalledTimes(1)
    // Falsy, so an older build does not take the row for a real artist.
    expect(table.rows.get("getInfo:db-unknown-1")).toMatchObject({ payload: false })
  })

  it("logs a write the database refuses", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    table.refuse = true
    await cachedArtistEnrichment("db-refused-2", async () => null)
    await new Promise((r) => setTimeout(r, 0))
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("write failed kind=getInfo err=not-null violation"))
    table.refuse = false
    spy.mockRestore()
  })
})

function memStore(): CacheStore & { rows: Map<string, { payload: unknown; fetched_at: string }> } {
  const rows = new Map<string, { payload: unknown; fetched_at: string }>()
  return {
    rows,
    async read(kind, key) { return rows.get(`${kind}:${key}`) ?? null },
    async write(kind, key, payload) { rows.set(`${kind}:${key}`, { payload, fetched_at: new Date().toISOString() }) },
  }
}

// ---------------------------------------------------------------------------
// cachedArtistEnrichment
// ---------------------------------------------------------------------------

describe("cachedArtistEnrichment", () => {
  it("MISS then HIT: fetchFn called once, second call served from store", async () => {
    const store = memStore()
    let calls = 0
    const fetchFn = async (name: string): Promise<ArtistEnrichment | null> => {
      void name
      calls++
      return { genres: ["jazz"], popularity: 50 }
    }

    // First call — cache miss, should call fetchFn
    const first = await cachedArtistEnrichment("jazz-artist-a1", fetchFn, store)
    expect(calls).toBe(1)
    expect(first).toEqual({ genres: ["jazz"], popularity: 50 })

    // Second call — cache hit, should NOT call fetchFn again
    const second = await cachedArtistEnrichment("jazz-artist-a1", fetchFn, store)
    expect(calls).toBe(1)
    expect(second).toEqual({ genres: ["jazz"], popularity: 50 })
  })

  it("NEGATIVE caching: not-found null is stored and served without re-fetching", async () => {
    const store = memStore()
    let calls = 0
    const fetchFn = async (name: string): Promise<ArtistEnrichment | null> => {
      void name
      calls++
      return null  // Genuine not-found
    }

    const first = await cachedArtistEnrichment("nonexistent-artist-b2", fetchFn, store)
    expect(calls).toBe(1)
    expect(first).toBeNull()
    // A "not found" row should have been written
    expect(store.rows.size).toBe(1)

    const second = await cachedArtistEnrichment("nonexistent-artist-b2", fetchFn, store)
    expect(calls).toBe(1)  // Still 1 — served from store
    expect(second).toBeNull()
  })

  it("TRANSIENT not cached: throw from fetchFn leaves store empty, next call re-fetches", async () => {
    const store = memStore()
    let calls = 0
    let shouldThrow = true
    const fetchFn = async (name: string): Promise<ArtistEnrichment | null> => {
      void name
      calls++
      if (shouldThrow) throw new Error("network error")
      return { genres: ["rock"], popularity: 60 }
    }

    // First call — transient failure, returns null, store NOT written
    const first = await cachedArtistEnrichment("transient-artist-c3", fetchFn, store)
    expect(calls).toBe(1)
    expect(first).toBeNull()
    expect(store.rows.size).toBe(0)  // No row written — transient must not be cached

    // Second call with fetchFn now succeeding — should re-fetch (not use non-existent cache)
    shouldThrow = false
    const second = await cachedArtistEnrichment("transient-artist-c3", fetchFn, store)
    expect(calls).toBe(2)  // Re-fetched
    expect(second).toEqual({ genres: ["rock"], popularity: 60 })
  })

  it("STALE negative re-fetch: expired negative row triggers a live fetch", async () => {
    const store = memStore()
    // Write a negative row with an old fetched_at (13h ago, past NEG_TTL_MS=12h)
    const oldTimestamp = new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString()
    store.rows.set("getInfo:stale-negative-artist-d4", { payload: false, fetched_at: oldTimestamp })

    let calls = 0
    const fetchFn = async (name: string): Promise<ArtistEnrichment | null> => {
      void name
      calls++
      return { genres: ["blues"], popularity: 40 }
    }

    // The stale negative should be re-fetched
    const result = await cachedArtistEnrichment("stale-negative-artist-d4", fetchFn, store)
    expect(calls).toBe(1)
    expect(result).toEqual({ genres: ["blues"], popularity: 40 })
  })
})

// ---------------------------------------------------------------------------
// cachedArtistSearch
// ---------------------------------------------------------------------------

describe("cachedArtistSearch", () => {
  it("MISS then HIT: fetchFn called once, second call served from store", async () => {
    const store = memStore()
    let calls = 0
    const fetchFn = async (query: string, limit: number): Promise<string[]> => {
      void query; void limit
      calls++
      return ["Radiohead", "Radioactive"]
    }

    const first = await cachedArtistSearch("radio-query-e1", 5, fetchFn, store)
    expect(calls).toBe(1)
    expect(first).toEqual(["Radiohead", "Radioactive"])

    const second = await cachedArtistSearch("radio-query-e1", 5, fetchFn, store)
    expect(calls).toBe(1)  // Served from store
    expect(second).toEqual(["Radiohead", "Radioactive"])
  })

  it("NEGATIVE (empty) cached on short TTL: empty result stored, second call served from store", async () => {
    const store = memStore()
    let calls = 0
    const fetchFn = async (query: string, limit: number): Promise<string[]> => {
      void query; void limit
      calls++
      return []
    }

    const first = await cachedArtistSearch("empty-search-f2", 5, fetchFn, store)
    expect(calls).toBe(1)
    expect(first).toEqual([])
    expect(store.rows.size).toBe(1)  // Negative row written

    const second = await cachedArtistSearch("empty-search-f2", 5, fetchFn, store)
    expect(calls).toBe(1)  // Served from store (within NEG_TTL)
    expect(second).toEqual([])
  })

  it("TRANSIENT throw not cached: fetchFn throws → rejects (not []), store empty, next call re-fetches", async () => {
    const store = memStore()
    let calls = 0
    let shouldThrow = true
    const fetchFn = async (query: string, limit: number): Promise<string[]> => {
      void query; void limit
      calls++
      if (shouldThrow) throw new Error("timeout")
      return ["Artist One"]
    }

    // First call — transient failure
    await expect(cachedArtistSearch("transient-search-g3", 5, fetchFn, store)).rejects.toThrow("timeout")
    expect(calls).toBe(1)
    expect(store.rows.size).toBe(0)  // No row written

    // Second call — now succeeding, must re-fetch
    shouldThrow = false
    const second = await cachedArtistSearch("transient-search-g3", 5, fetchFn, store)
    expect(calls).toBe(2)
    expect(second).toEqual(["Artist One"])
  })
})

// ---------------------------------------------------------------------------
// Write-behind: the fetch path never waits on (or fails from) the cache write
// ---------------------------------------------------------------------------

describe("cache writes are write-behind", () => {
  it("returns the fresh payload while the write is still pending, and the write lands", async () => {
    let release!: () => void
    const writes: string[] = []
    const store: CacheStore = {
      async read() { return null },
      write: (kind, key) => new Promise<void>((r) => { release = () => { writes.push(`${kind}:${key}`); r() } }),
    }
    const out = await cachedArtistEnrichment("wb-artist-1", async () => ({ genres: ["dub"], popularity: 10 }), store)
    expect(out).toEqual({ genres: ["dub"], popularity: 10 })
    expect(writes).toEqual([]) // write issued but not awaited
    release()
    await Promise.resolve()
    expect(writes).toEqual(["getInfo:wb-artist-1"])
  })

  it("a failing write is logged, not thrown", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    const store: CacheStore = {
      async read() { return null },
      async write() { throw new Error("db down") },
    }
    const out = await cachedArtistSearch("wb-query-1", 5, async () => ["x"], store)
    expect(out).toEqual(["x"])
    await new Promise((r) => setTimeout(r, 0))
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("[lfm-cache] write failed kind=search err=db down"))
    spy.mockRestore()
  })
})

describe("prefetchCacheRows", () => {
  it("one readMany serves each prefetched key's next read; later reads go to the store", async () => {
    const store = memStore()
    store.rows.set("getInfo:a", { payload: { genres: ["jazz"], popularity: 40 }, fetched_at: new Date().toISOString() })
    const readMany = vi.fn(async (kind: string, keys: string[]) =>
      new Map(keys.flatMap((k) => { const r = store.rows.get(`${kind}:${k}`); return r ? [[k, r] as const] : [] })),
    )
    const read = vi.spyOn(store, "read")
    const s: CacheStore = { ...store, read: store.read.bind(store), readMany }
    await prefetchCacheRows("getInfo", ["A", "B"], s)
    expect(readMany).toHaveBeenCalledExactlyOnceWith("getInfo", ["a", "b"])

    const fetchFn = vi.fn(async (): Promise<ArtistEnrichment | null> => ({ genres: ["rock"], popularity: 10 }))
    expect(await cachedArtistEnrichment("A", fetchFn, s)).toEqual({ genres: ["jazz"], popularity: 40 }) // prefetched hit
    expect(await cachedArtistEnrichment("B", fetchFn, s)).toEqual({ genres: ["rock"], popularity: 10 }) // prefetched miss → live
    expect(read).not.toHaveBeenCalled()
    await cachedArtistEnrichment("A", fetchFn, s) // consumed: a normal read now
    expect(read).toHaveBeenCalledTimes(1)
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it("a failed readMany leaves the per-key reads as before", async () => {
    const store = memStore()
    const s: CacheStore = { ...store, read: vi.fn(store.read), readMany: async () => { throw new Error("db down") } }
    await prefetchCacheRows("similar", ["X", "Y"], s)
    await cachedArtistEnrichment("X", async () => null, s)
    expect(s.read).toHaveBeenCalledTimes(1)
  })
})

describe("expired rows while Last.fm is failing", () => {
  it("are served instead of nothing, and are not re-stamped as fresh", async () => {
    const s = memStore()
    const fetched_at = "2020-01-01T00:00:00Z"
    const refs = [{ name: "B", match: 1 }]
    s.rows.set("similar:old-a", { payload: refs, fetched_at })
    s.rows.set("tag_top:old-tag:20", { payload: ["T"], fetched_at })
    s.rows.set("getInfo:old-a", { payload: { genres: ["jazz"], popularity: 1 }, fetched_at })
    s.rows.set("search:old-q:5", { payload: ["Q"], fetched_at })
    const down = async () => { throw new Error("403") }
    expect(await cachedSimilarArtistNames("old-a", down, s)).toEqual(refs)
    expect(await cachedTagArtistNames("old-tag", 20, down, s)).toEqual(["T"])
    expect(await cachedArtistEnrichment("old-a", down, s)).toEqual({ genres: ["jazz"], popularity: 1 })
    expect(await cachedArtistSearch("old-q", 5, down, s)).toEqual(["Q"])
    expect([...s.rows.values()].every((r) => r.fetched_at === fetched_at)).toBe(true)
  })
})

describe("cachedSimilarArtistNames: a failed call with no stored answer (#349)", () => {
  it("throws, and an empty answer is an answer", async () => {
    const s = memStore()
    await expect(cachedSimilarArtistNames("new-a", async () => { throw new Error("500") }, s)).rejects.toThrow("500")
    s.rows.set("similar:none", { payload: [{ name: "B", match: 1 }], fetched_at: "2020-01-01T00:00:00Z" })
    expect(await cachedSimilarArtistNames("none", async () => [], s)).toEqual([])
    expect(s.rows.size).toBe(1)
  })
})

describe("cachedTagArtistNames: a failed call with no stored answer (#352)", () => {
  it("throws and stores nothing; a stored empty is still an answer", async () => {
    const s = memStore()
    await expect(cachedTagArtistNames("new-tag", 20, async () => { throw new Error("500") }, s)).rejects.toThrow("500")
    expect(s.rows.size).toBe(0)
    s.rows.set("tag_top:none:20", { payload: [], fetched_at: "2020-01-01T00:00:00Z" })
    expect(await cachedTagArtistNames("none", 20, async () => { throw new Error("500") }, s)).toEqual([])
  })
})

describe("cachedArtistEnrichment: overlapping strict and lenient lookups (#284)", () => {
  const store = (): CacheStore => ({ read: async () => null, write: async () => {} })
  const gate = () => {
    let release!: () => void
    const wait = new Promise<void>((r) => { release = r })
    return { wait, release }
  }

  it("a lenient caller joining a failing strict lookup gets null, not its rejection", async () => {
    const g = gate()
    const fetchFn = vi.fn(async (): Promise<ArtistEnrichment | null> => { await g.wait; throw new Error("503") })
    const strict = cachedArtistEnrichment("overlap-a", fetchFn, store(), true)
    const lenient = cachedArtistEnrichment("overlap-a", fetchFn, store())
    g.release()
    await expect(strict).rejects.toThrow("503")
    expect(await lenient).toBeNull()
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it("a strict caller joining a failing lenient lookup still hears about the failure", async () => {
    const g = gate()
    const fetchFn = vi.fn(async (): Promise<ArtistEnrichment | null> => { await g.wait; throw new Error("503") })
    const lenient = cachedArtistEnrichment("overlap-b", fetchFn, store())
    const strict = cachedArtistEnrichment("overlap-b", fetchFn, store(), true)
    g.release()
    expect(await lenient).toBeNull()
    await expect(strict).rejects.toThrow("503")
  })

  it("one resolve of two names survives a strict lookup of the first failing", async () => {
    const g = gate()
    const fetchFn = async (name: string): Promise<ArtistEnrichment | null> => {
      await g.wait
      if (name === "Shared") throw new Error("503")
      return { genres: ["rock"], popularity: 5 }
    }
    const strict = cachedArtistEnrichment("Shared", fetchFn, store(), true)
    const both = Promise.all(["Shared", "Fine"].map((n) => cachedArtistEnrichment(n, fetchFn, store())))
    g.release()
    await expect(strict).rejects.toThrow()
    expect(await both).toEqual([null, { genres: ["rock"], popularity: 5 }])
  })
})
