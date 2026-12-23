import { describe, it, expect, vi } from "vitest"
import { cached, prefetchCacheRows, type CacheStore } from "./cache"
import type { ArtistEnrichment, LastfmArtistCandidate } from "./types"

/** A search hit by name only (the read-through stores whatever the adapter parsed). */
const hit = (name: string): LastfmArtistCandidate => ({ name, mbid: null, listeners: 0, imageUrl: null })

// Stands in for the default Supabase store, with the column rule of migration 0029.
const table = vi.hoisted(() => ({ rows: new Map<string, unknown>(), refuse: false, reads: 0, failIn: "" }))
vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: () => ({
    from: () => {
      const where: string[] = []
      const query = {
        select: () => query,
        eq: (_col: string, value: string) => (where.push(value), query),
        maybeSingle: async () => (table.reads++, { data: table.rows.get(where.join(":")) ?? null, error: null }),
        // An `in` read: the chunk holding `failIn` fails.
        filter: async (_col: string, _op: string, list: string) => {
          const keys = list.slice(1, -1).split(",")
          if (keys.includes(table.failIn)) return { data: null, error: { message: "chunk failed" } }
          return { data: keys.flatMap((k) => table.rows.get(`${where[0]}:${k}`) ?? []), error: null }
        },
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
    expect(await cached("getInfo", "db-unknown-1", fetchFn)).toBeNull()
    expect(await cached("getInfo", "db-unknown-1", fetchFn)).toBeNull()
    expect(fetchFn).toHaveBeenCalledTimes(1)
    // Falsy, so an older build does not take the row for a real artist.
    expect(table.rows.get("getInfo:db-unknown-1")).toMatchObject({ payload: false })
  })

  it("logs a write the database refuses", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    table.refuse = true
    await cached("getInfo", "db-refused-2", async () => null)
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
// getInfo
// ---------------------------------------------------------------------------

describe("getInfo", () => {
  it("MISS then HIT: fetchFn called once, second call served from store", async () => {
    const store = memStore()
    let calls = 0
    const fetchFn = async (): Promise<ArtistEnrichment | null> => {
      calls++
      return { genres: ["jazz"], popularity: 50 }
    }

    // First call — cache miss, should call fetchFn
    const first = await cached("getInfo", "jazz-artist-a1", fetchFn, store)
    expect(calls).toBe(1)
    expect(first).toEqual({ genres: ["jazz"], popularity: 50 })

    // Second call — cache hit, should NOT call fetchFn again
    const second = await cached("getInfo", "jazz-artist-a1", fetchFn, store)
    expect(calls).toBe(1)
    expect(second).toEqual({ genres: ["jazz"], popularity: 50 })
  })

  it("NEGATIVE caching: not-found null is stored and served without re-fetching", async () => {
    const store = memStore()
    let calls = 0
    const fetchFn = async (): Promise<ArtistEnrichment | null> => {
      calls++
      return null  // Genuine not-found
    }

    const first = await cached("getInfo", "nonexistent-artist-b2", fetchFn, store)
    expect(calls).toBe(1)
    expect(first).toBeNull()
    // A "not found" row should have been written
    expect(store.rows.size).toBe(1)

    const second = await cached("getInfo", "nonexistent-artist-b2", fetchFn, store)
    expect(calls).toBe(1)  // Still 1 — served from store
    expect(second).toBeNull()
  })

  it("TRANSIENT not cached: throw from fetchFn leaves store empty, next call re-fetches", async () => {
    const store = memStore()
    let calls = 0
    let shouldThrow = true
    const fetchFn = async (): Promise<ArtistEnrichment | null> => {
      calls++
      if (shouldThrow) throw new Error("network error")
      return { genres: ["rock"], popularity: 60 }
    }

    // First call — transient failure with nothing stored: rejects, store NOT written
    await expect(cached("getInfo", "transient-artist-c3", fetchFn, store)).rejects.toThrow("network error")
    expect(calls).toBe(1)
    expect(store.rows.size).toBe(0)  // No row written — transient must not be cached

    // Second call with fetchFn now succeeding — should re-fetch (not use non-existent cache)
    shouldThrow = false
    const second = await cached("getInfo", "transient-artist-c3", fetchFn, store)
    expect(calls).toBe(2)  // Re-fetched
    expect(second).toEqual({ genres: ["rock"], popularity: 60 })
  })

  it("STALE negative re-fetch: expired negative row triggers a live fetch", async () => {
    const store = memStore()
    // Write a negative row with an old fetched_at (13h ago, past NEG_TTL_MS=12h)
    const oldTimestamp = new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString()
    store.rows.set("getInfo:stale-negative-artist-d4", { payload: false, fetched_at: oldTimestamp })

    let calls = 0
    const fetchFn = async (): Promise<ArtistEnrichment | null> => {
      calls++
      return { genres: ["blues"], popularity: 40 }
    }

    // The stale negative should be re-fetched
    const result = await cached("getInfo", "stale-negative-artist-d4", fetchFn, store)
    expect(calls).toBe(1)
    expect(result).toEqual({ genres: ["blues"], popularity: 40 })
  })
})

// ---------------------------------------------------------------------------
// search
// ---------------------------------------------------------------------------

describe("search", () => {
  it("MISS then HIT: fetchFn called once, second call served from store", async () => {
    const store = memStore()
    let calls = 0
    const fetchFn = async (): Promise<LastfmArtistCandidate[]> => {
      calls++
      return [hit("Radiohead"), hit("Radioactive")]
    }

    const first = await cached("search", `${"radio-query-e1"}:5`, fetchFn, store)
    expect(calls).toBe(1)
    expect(first).toEqual([hit("Radiohead"), hit("Radioactive")])

    const second = await cached("search", `${"radio-query-e1"}:5`, fetchFn, store)
    expect(calls).toBe(1)  // Served from store
    expect(second).toEqual([hit("Radiohead"), hit("Radioactive")])
  })

  it("NEGATIVE (empty) cached on short TTL: empty result stored, second call served from store", async () => {
    const store = memStore()
    let calls = 0
    const fetchFn = async (): Promise<LastfmArtistCandidate[]> => {
      calls++
      return []
    }

    const first = await cached("search", `${"empty-search-f2"}:5`, fetchFn, store)
    expect(calls).toBe(1)
    expect(first).toEqual([])
    expect(store.rows.size).toBe(1)  // Negative row written

    const second = await cached("search", `${"empty-search-f2"}:5`, fetchFn, store)
    expect(calls).toBe(1)  // Served from store (within NEG_TTL)
    expect(second).toEqual([])
  })

  it("TRANSIENT throw not cached: fetchFn throws → rejects (not []), store empty, next call re-fetches", async () => {
    const store = memStore()
    let calls = 0
    let shouldThrow = true
    const fetchFn = async (): Promise<LastfmArtistCandidate[]> => {
      calls++
      if (shouldThrow) throw new Error("timeout")
      return [hit("Artist One")]
    }

    // First call — transient failure
    await expect(cached("search", `${"transient-search-g3"}:5`, fetchFn, store)).rejects.toThrow("timeout")
    expect(calls).toBe(1)
    expect(store.rows.size).toBe(0)  // No row written

    // Second call — now succeeding, must re-fetch
    shouldThrow = false
    const second = await cached("search", `${"transient-search-g3"}:5`, fetchFn, store)
    expect(calls).toBe(2)
    expect(second).toEqual([hit("Artist One")])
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
    const out = await cached("getInfo", "wb-artist-1", async () => ({ genres: ["dub"], popularity: 10 }), store)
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
    const out = await cached("search", `${"wb-query-1"}:5`, async () => [hit("x")], store)
    expect(out).toEqual([hit("x")])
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
    expect(await cached("getInfo", "A", fetchFn, s)).toEqual({ genres: ["jazz"], popularity: 40 }) // prefetched hit
    expect(await cached("getInfo", "B", fetchFn, s)).toEqual({ genres: ["rock"], popularity: 10 }) // prefetched miss → live
    expect(read).not.toHaveBeenCalled()
    await cached("getInfo", "A", fetchFn, s) // consumed: a normal read now
    expect(read).toHaveBeenCalledTimes(1)
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it("a failed readMany leaves the per-key reads as before", async () => {
    const store = memStore()
    const s: CacheStore = { ...store, read: vi.fn(store.read), readMany: async () => { throw new Error("db down") } }
    await prefetchCacheRows("similar", ["X", "Y"], s)
    await cached("getInfo", "X", async () => null, s)
    expect(s.read).toHaveBeenCalledTimes(1)
  })
})

describe("reads asked together", () => {
  const fresh = (payload: unknown) => ({ payload, fetched_at: new Date().toISOString() })
  it("go in one readMany per kind; a lone read goes to the store's own read", async () => {
    const store = memStore()
    store.rows.set("tag_top:jazz:20", fresh(["A"]))
    const readMany = vi.fn(async (kind: string, keys: string[]) =>
      new Map(keys.flatMap((k) => { const r = store.rows.get(`${kind}:${k}`); return r ? [[k, r] as const] : [] })),
    )
    const s: CacheStore = { ...store, read: vi.fn(store.read.bind(store)), readMany }
    const live = vi.fn(async () => ["live"])
    expect(await Promise.all([cached("tag_top", "jazz:20", live, s), cached("tag_top", "Rock:20", live, s), cached("tag_top", "jazz:20", live, s)])).toEqual([["A"], ["live"], ["A"]])
    expect(readMany).toHaveBeenCalledExactlyOnceWith("tag_top", ["jazz:20", "rock:20"])
    expect(live).toHaveBeenCalledOnce()
    await cached("tag_top", "punk:20", live, s)
    expect(s.read).toHaveBeenCalledExactlyOnceWith("tag_top", "punk:20")
  })

  it("a readMany that fails leaves each key it did not answer to its own read", async () => {
    const store = memStore()
    store.rows.set("similar:b", fresh([{ name: "C", match: 1 }]))
    const s: CacheStore = { ...store, read: vi.fn(store.read.bind(store)), readMany: async () => { throw new Error("db down") } }
    const live = vi.fn(async () => [{ name: "L", match: 1 }])
    expect(await Promise.all([cached("similar", "a", live, s), cached("similar", "b", live, s)])).toEqual([[{ name: "L", match: 1 }], [{ name: "C", match: 1 }]])
    expect(s.read).toHaveBeenCalledTimes(2)
  })
})

describe("reads asked together, on a store that fails", () => {
  /** Settles within 200 ms or says "hung". */
  const settles = (p: Promise<unknown>) => Promise.race([p.then((v) => ({ v }), (e: Error) => ({ e: e.message })), new Promise((r) => setTimeout(() => r("hung"), 200))])
  const live = async () => ["live"]

  it("a store whose read rejects rejects cached(), as without batching, alone or in a batch", async () => {
    const s: CacheStore = { read: async () => { throw new Error("read down") }, write: async () => {}, readMany: async () => { throw new Error("many down") } }
    expect(await settles(cached("tag_top", "lone:20", live, s))).toEqual({ e: "read down" })
    expect(await Promise.all([settles(cached("tag_top", "x:20", live, s)), settles(cached("tag_top", "y:20", live, s))])).toEqual([{ e: "read down" }, { e: "read down" }])
  })

  it("a read or readMany that throws before returning a promise leaves no waiter hanging", async () => {
    const s: CacheStore = {
      read: (() => { throw new Error("sync read") }) as unknown as CacheStore["read"],
      write: async () => {},
      readMany: (() => { throw new Error("sync many") }) as unknown as NonNullable<CacheStore["readMany"]>,
    }
    expect(await settles(cached("tag_top", "slone:20", live, s))).toEqual({ e: "sync read" })
    expect(await Promise.all([settles(cached("tag_top", "sx:20", live, s)), settles(cached("tag_top", "sy:20", live, s))])).toEqual([{ e: "sync read" }, { e: "sync read" }])
  })
})

describe("prefetchCacheRows on the default store", () => {
  it("keeps the rows of the chunks that answered when one chunk fails; that chunk's keys read one by one", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    const keys = Array.from({ length: 250 }, (_, i) => `pf-chunk-${i}`) // two chunks: 200 and 50
    const payload = { genres: ["jazz"], popularity: 40 }
    for (const k of [keys[0], keys[249]]) table.rows.set(`getInfo:${k}`, { kind: "getInfo", key: k, payload, fetched_at: new Date().toISOString() })
    table.failIn = keys[249]
    table.reads = 0
    await prefetchCacheRows("getInfo", keys)
    const live = vi.fn(async () => null)
    expect(await cached("getInfo", keys[0], live)).toEqual(payload) // from the chunk that answered
    expect(await cached("getInfo", keys[249], live)).toEqual(payload) // its chunk failed: its own read
    expect(table.reads).toBe(1)
    expect(live).not.toHaveBeenCalled()
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("[lfm-cache] prefetch failed kind=getInfo err=chunk failed"))
    table.failIn = ""
    spy.mockRestore()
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
    s.rows.set("search:old-q:5", { payload: [hit("Q")], fetched_at })
    const down = async () => { throw new Error("403") }
    expect(await cached("similar", "old-a", down, s)).toEqual(refs)
    expect(await cached("tag_top", `${"old-tag"}:20`, down, s)).toEqual(["T"])
    expect(await cached("getInfo", "old-a", down, s)).toEqual({ genres: ["jazz"], popularity: 1 })
    expect(await cached("search", `${"old-q"}:5`, down, s)).toEqual([hit("Q")])
    expect([...s.rows.values()].every((r) => r.fetched_at === fetched_at)).toBe(true)
  })
})

describe("similar: a failed call with no stored answer (#349)", () => {
  it("throws, and an empty answer is an answer", async () => {
    const s = memStore()
    await expect(cached("similar", "new-a", async () => { throw new Error("500") }, s)).rejects.toThrow("500")
    s.rows.set("similar:none", { payload: [{ name: "B", match: 1 }], fetched_at: "2020-01-01T00:00:00Z" })
    expect(await cached("similar", "none", async () => [], s)).toEqual([])
    expect(s.rows.size).toBe(1)
  })
})

describe("tag_top: a failed call with no stored answer (#352)", () => {
  it("throws and stores nothing; a stored empty is still an answer", async () => {
    const s = memStore()
    await expect(cached("tag_top", `${"new-tag"}:20`, async () => { throw new Error("500") }, s)).rejects.toThrow("500")
    expect(s.rows.size).toBe(0)
    s.rows.set("tag_top:none:20", { payload: [], fetched_at: "2020-01-01T00:00:00Z" })
    expect(await cached("tag_top", `${"none"}:20`, async () => { throw new Error("500") }, s)).toEqual([])
  })
})

describe("a failed call with only an expired not-found stored", () => {
  it("throws: an old not-found is not an answer (a caller would stamp it for a week, #284)", async () => {
    const s = memStore()
    s.rows.set("getInfo:old-gone", { payload: false, fetched_at: "2020-01-01T00:00:00Z" })
    await expect(cached("getInfo", "old-gone", async () => { throw new Error("503") }, s)).rejects.toThrow("503")
  })
})

describe("overlapping lookups of one key", () => {
  const store = (): CacheStore => ({ read: async () => null, write: async () => {} })
  const gate = () => {
    let release!: () => void
    const wait = new Promise<void>((r) => { release = r })
    return { wait, release }
  }

  it("share one live call, and every caller hears of its failure", async () => {
    const g = gate()
    const fetchFn = vi.fn(async (): Promise<ArtistEnrichment | null> => { await g.wait; throw new Error("503") })
    const one = cached("getInfo", "overlap-a", fetchFn, store())
    const two = cached("getInfo", "Overlap-A", fetchFn, store())
    g.release()
    await expect(one).rejects.toThrow("503")
    await expect(two).rejects.toThrow("503")
    expect(fetchFn).toHaveBeenCalledTimes(1)
    // Settled: the next lookup is a new call.
    await expect(cached("getInfo", "overlap-a", fetchFn, store())).rejects.toThrow("503")
    expect(fetchFn).toHaveBeenCalledTimes(2)
  })

  it("the same key of another kind is its own lookup", async () => {
    const tag = vi.fn(async () => ["T"])
    const search = vi.fn(async () => [hit("S")])
    expect(await Promise.all([cached("tag_top", "x:5", tag, store()), cached("search", "x:5", search, store())])).toEqual([["T"], [hit("S")]])
    expect(tag).toHaveBeenCalledOnce()
    expect(search).toHaveBeenCalledOnce()
  })
})
