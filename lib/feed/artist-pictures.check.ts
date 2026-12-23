// Artist pictures and cover colours on the real `artists` table: the nightly colour backlog read (its filter, its order and the
// wrap past a pinned start), what is stored and what is not, and which artists the nightly 300 reaches.
import { randomUUID } from "node:crypto"
import { afterAll, afterEach, expect, it, vi } from "vitest"
import { admin, cleanup, countingClient, kit, newUser } from "@/lib/feed-queue/check-kit"
import { NO_COLOUR } from "@/lib/color-utils"

// A cover that cannot be read ("broken") gives the fallback colour, as the real extraction does.
const extract = vi.hoisted(() => vi.fn(async (url: string): Promise<string> => (url.includes("broken") ? "#8b5cf6" : "#abcdef")))
vi.mock("@/lib/colour-extraction", () => ({ extractArtistColor: extract }))

const { readColourBacklog, fillArtistPictures, fillArtistColours, backfillArtistPictures } = await vi.importActual<typeof import("./artist-pictures")>("./artist-pictures")

// Ids at both ends of the uuid order, so the start sits between them and nothing else in the table sorts past either.
const id = (prefix: string, n: number) => `${prefix}-0000-4000-8000-${String(n).padStart(12, "0")}`
const HIGH = "fffffff9"
const LOW = "00000000"
const START = "fffffff8-0000-4000-8000-000000000000"
const IMG = "https://i.scdn.co/check"
const rows = [
  { id: id(HIGH, 1), key: "high null", image_url: IMG, artist_color: null },
  { id: id(HIGH, 2), key: "high fallback", image_url: IMG, artist_color: NO_COLOUR },
  { id: id(HIGH, 3), key: "high coloured", image_url: IMG, artist_color: "#112233" },
  { id: id(HIGH, 4), key: "high no image", image_url: null, artist_color: null },
  { id: id(LOW, 1), key: "low null", image_url: IMG, artist_color: null },
  { id: id(LOW, 2), key: "low fallback", image_url: IMG, artist_color: NO_COLOUR },
  { id: id(LOW, 3), key: "low coloured", image_url: IMG, artist_color: "#112233" },
  { id: id(LOW, 4), key: "low no image", image_url: null, artist_color: null },
]
const ours = new Map(rows.map((r) => [r.id, r.key]))

afterAll(async () => {
  await admin.from("artists").delete().in("id", [...ours.keys()])
})
afterEach(cleanup)

/** Artists named for cleanup: key -> fields (name and name_lower are filled in). Returns key -> id. */
async function artists(u: { tag: string }, specs: Record<string, Record<string, unknown>>, id: (key: string) => string = () => randomUUID()) {
  const ids = Object.fromEntries(Object.keys(specs).map((k) => [k, id(k)]))
  const rows = Object.entries(specs).map(([k, f]) => ({ id: ids[k], name: `${u.tag}-${k}`, name_lower: `${u.tag}-${k}`, ...f }))
  for (let i = 0; i < rows.length; i += 200) {
    const { error } = await admin.from("artists").insert(rows.slice(i, i + 200))
    if (error) throw new Error(error.message)
  }
  return ids
}
const colourOf = async (id: string) => (await admin.from("artists").select("artist_color").eq("id", id).single()).data!.artist_color as string | null

it("the colour backlog read takes null and fallback colours with a picture, from the start and wrapping past it", async () => {
  const { error } = await admin.from("artists").insert(rows.map(({ key, ...r }) => ({ ...r, name: `backlog-${key}`, name_lower: `backlog-${key}` })))
  expect(error).toBeNull()
  const got = (await readColourBacklog(admin, START)).filter((r) => ours.has(r.id)).map((r) => ours.get(r.id))
  // The rows at or after the start come first, then the read wraps to the lowest ids.
  expect(got).toEqual(["high null", "high fallback", "low null", "low fallback"])
})

it("#167: stores the album cover for an artist without a picture and never replaces one", async () => {
  const u = await newUser()
  const ids = await artists(u, { new: { image_url: null }, old: { image_url: "https://i.scdn.co/real" }, none: { image_url: null } })
  const track = (albumImageUrl: string) => ({ previewUrl: "https://a/x.m4a", albumImageUrl })
  const { error } = await admin.from("artist_tracks_cache").insert([
    { artist_id: ids.new, tracks: [track("https://is1-ssl.mzstatic.com/a.jpg")], source: "itunes" },
    { artist_id: ids.old, tracks: [track("https://is1-ssl.mzstatic.com/b.jpg")], source: "itunes" },
  ])
  expect(error).toBeNull()
  const got = await fillArtistPictures(countingClient(), [ids.new, ids.old, ids.none])
  const stored = (await admin.from("artists").select("id, image_url").in("id", Object.values(ids))).data!
  expect(Object.fromEntries(stored.map((a) => [a.id, a.image_url]))).toEqual({
    [ids.new]: "https://is1-ssl.mzstatic.com/a.jpg",
    [ids.old]: "https://i.scdn.co/real",
    [ids.none]: null,
  })
  expect([...got.keys()].sort()).toEqual([ids.new, ids.old].sort())
})

it("#349: a failed colour extraction is not stored, so a later pass or night retries it", async () => {
  const u = await newUser()
  const ids = await artists(u, { ok: { artist_color: null }, broken: { artist_color: null } })
  const row = (k: string) => ({ artist_id: ids[k], artist_data: { imageUrl: `https://i.scdn.co/${u.tag}/${k}` } })
  const got = await fillArtistColours(countingClient(), [row("ok"), row("broken")], new Map())
  expect([await colourOf(ids.ok), await colourOf(ids.broken)]).toEqual(["#abcdef", null])
  expect(got.get(ids.ok)).toBe("#abcdef")
  expect(got.get(ids.broken) ?? null).toBeNull()
})

it("a colour pass on a clock starts no batch after its deadline: one batch of 5 runs, the rest is left for the nightly job", async () => {
  const u = await newUser()
  const keys = Array.from({ length: 7 }, (_, i) => `a${i}`)
  const ids = await artists(u, Object.fromEntries(keys.map((k) => [k, { artist_color: null }])))
  const deadline = Date.now() + 60_000
  extract.mockClear()
  vi.useFakeTimers({ toFake: ["Date"] })
  // Each extraction takes the clock past the deadline, as a slow download would.
  extract.mockImplementation(async () => (vi.setSystemTime(deadline + 1), "#abcdef"))
  try {
    await fillArtistColours(admin, keys.map((k) => ({ artist_id: ids[k], artist_data: { imageUrl: `https://i.scdn.co/${u.tag}/${k}` } })), new Map(), deadline)
  } finally {
    vi.useRealTimers()
    extract.mockImplementation(async (url: string) => (url.includes("broken") ? "#8b5cf6" : "#abcdef"))
  }
  expect(extract).toHaveBeenCalledTimes(5)
})

it("#349: the nightly retries a fallback stored before the fix, and still stores no fallback", async () => {
  expect(NO_COLOUR).toBe("#8b5cf6")
  const u = await newUser()
  const img = (k: string) => `https://i.scdn.co/${u.tag}/${k}`
  const ids = await artists(u, {
    old: { image_url: img("old"), artist_color: NO_COLOUR },
    broken: { image_url: img("broken"), artist_color: null },
    done: { image_url: img("done"), artist_color: "#123456" },
  })
  await backfillArtistPictures(countingClient(), Date.now() + 10_000)
  expect([await colourOf(ids.old), await colourOf(ids.broken), await colourOf(ids.done)]).toEqual(["#abcdef", null, "#123456"])
})

it("#352: a colour the nightly backfill cannot store is logged with its artist", async () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => {})
  const u = await newUser()
  const ids = await artists(u, { stuck: { image_url: `https://i.scdn.co/${u.tag}/ok`, artist_color: null } })
  kit.failing({ table: "artists", method: "PATCH" })
  await backfillArtistPictures(countingClient(), Date.now() + 10_000)
  expect(err).toHaveBeenCalledWith(`[artist-pictures] backfill colour write failed id=${ids.stuck} err=injected failure`)
  expect(await colourOf(ids.stuck)).toBeNull()
})

it("#349: colours that fail every night cannot keep a newer artist out of the nightly 300", async () => {
  const u = await newUser()
  const tail = () => randomUUID().slice(1)
  const stuck = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`s${i}`, { image_url: `https://i.scdn.co/${u.tag}/broken`, artist_color: null }]))
  // The stuck ones sort below the pivot below, the new one above it.
  const ids = await artists(u, { ...stuck, fresh: { image_url: `https://i.scdn.co/${u.tag}/new`, artist_color: null } }, (k) => (k === "fresh" ? `f${tail()}` : `a${tail()}`))
  extract.mockClear()
  const pivot = vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue("e0000000-0000-4000-8000-000000000000")
  await backfillArtistPictures(countingClient(), Date.now() + 60_000)
  pivot.mockRestore()
  expect(await colourOf(ids.fresh)).toBe("#abcdef")
  // The read wraps past the start: 1 new row, then 299 stuck ones.
  expect(extract.mock.calls.filter(([url]) => String(url).includes(u.tag))).toHaveLength(300)
})
