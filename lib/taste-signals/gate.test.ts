import { describe, it, expect } from "vitest"
import { createFakeSupabase, type Tables } from "@/lib/recommendation/__fixtures__/fake-supabase"
import { loadGate, preloadExclusionRows, type GateRun } from "./gate"

const NOW = new Date("2026-04-20T00:00:00Z")
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 24 * 60 * 60 * 1000).toISOString()

const FEED: GateRun = { playThreshold: 5, starting: [], picks: [], favourites: [] }

/** Why an artist found through similar artists is hidden. */
async function loadReasons(...args: Parameters<typeof loadGate>) {
  const gate = await loadGate(...args)
  return { reason: (artist: Parameters<typeof gate>[0]) => gate(artist, "similar") }
}
async function load(tables: Tables, policy: GateRun) {
  const fake = createFakeSupabase({ listened_artists: [], feedback: [], recommendation_cache: [], ...tables })
  return loadReasons(fake.client, "u1", policy, NOW)
}
const a = (id: string, name = `Artist ${id}`) => ({ id, name })

describe("loadGate — listened", () => {
  const listened = {
    listened_artists: [
      { user_id: "u1", artist_id: "over", play_count: 6 },
      { user_id: "u1", artist_id: "at", play_count: 5 },
      { user_id: "u1", artist_id: "zero", play_count: 0 },
      { user_id: "u1", artist_id: "nullcount", play_count: null },
      { user_id: "u1", artist_id: null, lastfm_artist_name: "Boards Of Canada", play_count: 50 },
      { user_id: "u2", artist_id: "other-user", play_count: 999 },
    ],
  }

  it("feed: hides only play_count > threshold, by id and by name key for id-less rows", async () => {
    const ex = await load(listened, FEED)
    expect(ex.reason(a("over"))).toBe("listened")
    expect(ex.reason(a("at"))).toBeNull()
    expect(ex.reason(a("zero"))).toBeNull()
    expect(ex.reason(a("nullcount"))).toBeNull()
    expect(ex.reason(a("x", "boards of canada"))).toBe("listened")
    expect(ex.reason(a("other-user"))).toBeNull()
  })
})

describe("loadGate — feedback + cooldown", () => {
  const tables: Tables = {
    feedback: [
      { user_id: "u1", artist_id: "down", signal: "thumbs_down", deleted_at: null },
      { user_id: "u1", artist_id: "undone", signal: "thumbs_down", deleted_at: daysAgo(1) },
      { user_id: "u1", artist_id: "up", signal: "thumbs_up", deleted_at: null },
    ],
    recommendation_cache: [
      { user_id: "u1", artist_id: "seen6", seen_at: daysAgo(6), skip_at: null },
      { user_id: "u1", artist_id: "seen8", seen_at: daysAgo(8), skip_at: null },
      { user_id: "u1", artist_id: "skipped", seen_at: daysAgo(100), skip_at: daysAgo(100) },
      { user_id: "u1", artist_id: "fresh", seen_at: null, skip_at: null },
    ],
    listened_artists: [{ user_id: "u1", artist_id: "down", play_count: 99 }],
  }

  it("thumbs-down (active only), 7-day seen cooldown, and permanent dismiss", async () => {
    const ex = await load(tables, FEED)
    expect(ex.reason(a("down"))).toBe("thumbs_down") // thumbs_down wins over listened
    expect(ex.reason(a("undone"))).toBeNull()
    expect(ex.reason(a("seen6"))).toBe("cooldown")
    expect(ex.reason(a("seen8"))).toBeNull()
    expect(ex.reason(a("skipped"))).toBe("cooldown")
    expect(ex.reason(a("fresh"))).toBeNull()
  })

  it("#175 F-B: thumbs-up and saved artists are hidden", async () => {
    const ex = await load({ ...tables, saves: [{ user_id: "u1", artist_id: "saved" }] }, FEED)
    expect(ex.reason(a("up"))).toBe("liked")
    expect(ex.reason(a("saved"))).toBe("liked")
    expect(ex.reason(a("seen8"))).toBeNull()
  })
})

describe("loadGate — verdicts follow the name across duplicate roster rows (#168)", () => {
  it("a thumbs-down, like or dismiss on one row hides a same-name row with another id", async () => {
    const ex = await load(
      {
        feedback: [
          { user_id: "u1", artist_id: "down1", signal: "thumbs_down", deleted_at: null },
          { user_id: "u1", artist_id: "up1", signal: "thumbs_up", deleted_at: null },
        ],
        recommendation_cache: [
          { user_id: "u1", artist_id: "skip1", seen_at: daysAgo(100), skip_at: daysAgo(100) },
          { user_id: "u1", artist_id: "seen1", seen_at: daysAgo(1), skip_at: null },
        ],
        artists: [
          { id: "down1", name: "Foo Band" },
          { id: "up1", name: "Liked Band" },
          { id: "skip1", name: "Skipped Band" },
          { id: "seen1", name: "Seen Band" },
        ],
      },
      FEED,
    )
    expect(ex.reason(a("down2", "foo band"))).toBe("thumbs_down")
    expect(ex.reason(a("up2", "Liked Band"))).toBe("liked")
    expect(ex.reason(a("skip2", "Skipped Band"))).toBe("cooldown")
    expect(ex.reason(a("seen2", "Seen Band"))).toBeNull() // passive seen stays id-only
    expect(ex.reason(a("other", "Other Band"))).toBeNull()
  })
})

describe("loadGate — reads past the 1000-row cap (#175 F16)", () => {
  it("pages listened, thumbs-down and cooldown reads until a short page", async () => {
    const many = (n: number, mk: (i: number) => Record<string, unknown>) =>
      Array.from({ length: n }, (_, i) => ({ id: `r${String(i).padStart(5, "0")}`, user_id: "u1", ...mk(i) }))
    const fake = createFakeSupabase({
      listened_artists: many(2500, (i) => ({ artist_id: `l${i}`, play_count: 99 })),
      feedback: many(1200, (i) => ({ artist_id: `d${i}`, signal: "thumbs_down", deleted_at: null })),
      recommendation_cache: many(1001, (i) => ({ artist_id: `s${i}`, seen_at: null, skip_at: daysAgo(30) })),
    })
    const ex = await loadReasons(fake.client, "u1", FEED, NOW)
    expect(ex.reason(a("l2499"))).toBe("listened")
    expect(ex.reason(a("d1199"))).toBe("thumbs_down")
    expect(ex.reason(a("s1000"))).toBe("cooldown")
    // 2500 rows -> pages of 1000, 1000, 500.
    expect(fake.queries.filter((q) => q.table === "listened_artists")).toHaveLength(3)
  })
})

describe("loadGate — keyset paging (#175 R8)", () => {
  it("a row removed before the cursor mid-read never makes a later row go missing", async () => {
    const fake = createFakeSupabase({
      listened_artists: Array.from({ length: 2000 }, (_, i) => ({
        id: `r${String(i).padStart(5, "0")}`, user_id: "u1", artist_id: `l${i}`, play_count: 99,
      })),
      feedback: [],
      recommendation_cache: [],
    })
    // After the first page is served, a row from that page is deleted (e.g. a
    // re-sync). Offset paging would then start page 2 one row late and skip l1000.
    const from = fake.client.from
    let pages = 0
    fake.client.from = (t: string) => {
      const q = from(t)
      if (t !== "listened_artists") return q
      const then = q.then
      q.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
        then((v: unknown) => {
          if (++pages === 1) fake.tables.listened_artists.shift()
          return v
        }).then(res, rej)
      return q
    }
    const ex = await loadReasons(fake.client, "u1", FEED, NOW)
    expect(ex.reason(a("l1000"))).toBe("listened")
    expect(ex.reason(a("l1999"))).toBe("listened")
  })
})

describe("preloadExclusionRows", () => {
  it("one preload serves several thresholds with the same reasons as fresh loads", async () => {
    const fake = createFakeSupabase({
      listened_artists: [
        { id: "l1", user_id: "u1", artist_id: "a7", play_count: 7 },
        { id: "l2", user_id: "u1", artist_id: null, lastfm_artist_name: "Named", play_count: 12 },
      ],
      feedback: [{ id: "f1", user_id: "u1", artist_id: "down", signal: "thumbs_down", deleted_at: null }],
      recommendation_cache: [],
    })
    const rows = preloadExclusionRows(fake.client, "u1")
    const probes = [a("a7"), a("x", "named"), a("down"), a("none")]
    for (const playThreshold of [5, 10]) {
      const policy: GateRun = { ...FEED, playThreshold }
      const shared = await loadReasons(fake.client, "u1", policy, NOW, rows)
      const fresh = await loadReasons(fake.client, "u1", policy, NOW)
      expect(probes.map((p) => shared.reason(p))).toEqual(probes.map((p) => fresh.reason(p)))
    }
    // 1 preload + 2 fresh loads; the shared loads never re-read.
    expect(fake.queries.filter((q) => q.table === "listened_artists")).toHaveLength(3)
  })
})

describe("loadGate — failed reads (#284)", () => {
  const tables: Tables = {
    feedback: [{ user_id: "u1", artist_id: "down", signal: "thumbs_down", deleted_at: null }],
    artists: [{ id: "down", name: "Passed Artist" }],
  }
  const loadWith = (fail: Record<string, "error">) => {
    const fake = createFakeSupabase({ listened_artists: [], recommendation_cache: [], saves: [], ...tables }, { fail })
    return loadGate(fake.client, "u1", FEED, NOW)
  }

  it.each(["listened_artists", "feedback", "recommendation_cache", "saves"])("a %s read error fails the load", async (table) => {
    await expect(loadWith({ [table]: "error" })).rejects.toThrow("exclusions read failed")
  })

  it("a failed name read fails the load instead of blocking by id only", async () => {
    await expect(loadWith({ artists: "error" })).rejects.toThrow("name read failed")
  })

  it("a verdict also covers the \"and\" spelling of an \"&\" name, which plays now (#164)", async () => {
    const ex = await load(
      { feedback: [{ user_id: "u1", artist_id: "m1", signal: "thumbs_down", deleted_at: null }], artists: [{ id: "m1", name: "Mumford & Sons" }] },
      FEED,
    )
    expect(ex.reason(a("m2", "Mumford and Sons"))).toBe("thumbs_down")
  })
})

describe("loadGate — joint credits follow their lead artist (#290)", () => {
  const JORGE = "Jorge Rivera-Herrans & Cast of EPIC: The Musical"
  const JORGE3 = "Jorge Rivera-Herrans, TROY & Cast of EPIC: The Musical"
  const traps = ["Earth, Wind & Fire", "Tyler, The Creator", "Simon & Garfunkel", "Florence + the Machine", "Nick Cave & The Bad Seeds", "Crosby, Stills, Nash & Young", "Emerson, Lake & Palmer", "Hall & Oates", "Mumford & Sons", "Iron & Wine"]

  it("hides the joint credit of a played artist, including one that is also a duplicate record", async () => {
    const ex = await load(
      {
        listened_artists: [
          // artist_id set, name only on the embedded roster row
          { user_id: "u1", artist_id: "jorge", play_count: 50, artists: { name: "Jorge Rivera-Herrans" } },
          { user_id: "u1", artist_id: "earth", play_count: 50, artists: [{ name: "Earth" }] },
          { user_id: "u1", artist_id: "tyler", play_count: 50, lastfm_artist_name: "Tyler" },
          { user_id: "u1", artist_id: "simon", play_count: 50, lastfm_artist_name: "Simon" },
          { user_id: "u1", artist_id: "nick", play_count: 50, lastfm_artist_name: "Nick Cave" },
        ],
      },
      FEED,
    )
    expect(ex.reason(a("x1", JORGE))).toBe("listened")
    expect(ex.reason(a("x2", JORGE3))).toBe("listened")
    expect(ex.reason(a("dup", "JORGE RIVERA-HERRANS"))).toBe("listened") // same artist, other id and spelling
    for (const t of traps) expect(ex.reason(a("t", t)), t).toBe(t === "Nick Cave & The Bad Seeds" ? "listened" : null)
  })

  it("a lead played at or under the threshold does not hide the credit; softening loosens it", async () => {
    const tables = { listened_artists: [{ user_id: "u1", artist_id: "jorge", play_count: 7, artists: { name: "Jorge Rivera-Herrans" } }] }
    expect((await load(tables, FEED)).reason(a("x", JORGE))).toBe("listened")
    expect((await load(tables, { ...FEED, playThreshold: 10 })).reason(a("x", JORGE))).toBeNull()
  })

  it("thumbs-down, dismiss and like of the lead each hide the credit; a seen-only lead does not", async () => {
    const ex = await load(
      {
        feedback: [
          { user_id: "u1", artist_id: "d", signal: "thumbs_down", deleted_at: null },
          { user_id: "u1", artist_id: "l", signal: "thumbs_up", deleted_at: null },
        ],
        recommendation_cache: [
          { user_id: "u1", artist_id: "s", seen_at: daysAgo(100), skip_at: daysAgo(100) },
          { user_id: "u1", artist_id: "p", seen_at: daysAgo(1), skip_at: null },
        ],
        saves: [{ user_id: "u1", artist_id: "v" }],
        artists: [
          { id: "d", name: "Down Artist" },
          { id: "l", name: "Liked Artist" },
          { id: "s", name: "Skipped Artist" },
          { id: "p", name: "Passive Artist" },
          { id: "v", name: "Saved Artist" },
        ],
      },
      FEED,
    )
    expect(ex.reason(a("1", "Down Artist & Friends"))).toBe("thumbs_down")
    expect(ex.reason(a("2", "Liked Artist, Someone Else"))).toBe("liked")
    expect(ex.reason(a("3", "Skipped Artist feat. Rapper"))).toBe("cooldown")
    expect(ex.reason(a("4", "Saved Artist with Friend"))).toBe("liked")
    expect(ex.reason(a("5", "Passive Artist & Friends"))).toBeNull()
  })

  it("a partner named second does not hide the credit", async () => {
    const ex = await load({ listened_artists: [{ user_id: "u1", artist_id: "c", play_count: 50, lastfm_artist_name: "Cast of EPIC" }] }, FEED)
    expect(ex.reason(a("x", "Jorge Rivera-Herrans & Cast of EPIC"))).toBeNull()
  })
})

describe("loadGate — a played credit makes its lead known (#290)", () => {
  it("hides the lead and its other credits, by the same threshold", async () => {
    const tables = { listened_artists: [{ user_id: "u1", artist_id: null, lastfm_artist_name: "Jorge Rivera-Herrans & Cast of EPIC", play_count: 50 }] }
    const ex = await load(tables, FEED)
    expect(ex.reason(a("x", "Jorge Rivera-Herrans"))).toBe("listened")
    expect(ex.reason(a("y", "Jorge Rivera-Herrans, TROY & Cast"))).toBe("listened")
    expect((await load(tables, { ...FEED, playThreshold: 99 })).reason(a("x", "Jorge Rivera-Herrans"))).toBeNull()
  })
})

describe("loadGate — the order of the reasons, and what differs by pool", () => {
  it("favourite and picked come first; T16 (#313) is today's one difference by pool", async () => {
    const played = (name: string) => ({ user_id: "u1", artist_id: null, lastfm_artist_name: name, play_count: 50 })
    const fake = createFakeSupabase({ listened_artists: [played("Fav One"), played("Like One")], saves: [{ user_id: "u1", artist_id: "like" }], artists: [{ id: "like", name: "Like One" }] })
    const gate = await loadGate(fake.client, "u1", { ...FEED, starting: ["Start One"], picks: ["Fav One", "Pick, One", "Duo One & Duo Two"], favourites: ["Fav One"] }, NOW)
    const per = (name: string) => (["similar", "bleed", "far"] as const).map((pool) => gate(a("x", name), pool))
    expect(per("fav one!")).toEqual(["favourite", "favourite", "favourite"]) // so it is not counted as listened in the log
    expect(per("Like One")).toEqual(["listened", "listened", "listened"]) // before liked, for the same reason
    expect(per("Duo One & Duo Two!")).toEqual(["picked", "picked", "picked"]) // a credit by its whole name, not only by its lead
    expect(per("Pick One")).toEqual(["picked", "picked", "picked"]) // another spelling of a pick: every pool (T1, #313)
    expect(per("Pick, One")).toEqual(["picked", "picked", "picked"])
    expect(per("Pick One & Guest")).toEqual(["picked", "picked", "picked"]) // a credit a pick leads
    expect(per("Guest & Pick One")).toEqual([null, null, null]) // not one where the pick comes second
    expect(per("Start One & Guest")).toEqual([null, "starting", "starting"]) // T16
    expect(per("Start, One")).toEqual([null, null, null])
  })
})
