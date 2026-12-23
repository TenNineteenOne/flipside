/** What the MusicBrainz backfill writes to artists on the real schema: its retry stamps, the id it reuses, and what it keeps when a unique id is taken (#159, #175). */
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { admin, call, cleanup, newUser, quietBystander, type U } from "@/lib/feed-queue/check-kit"
import type { MbExternalIds, MbResult } from "@/lib/artist-identity/musicbrainz"
import { GET } from "./route"

// check-setup's MusicBrainz finds nothing; here each artist gets its own answer.
const mb = vi.hoisted(() => ({ search: new Map<string, unknown>(), rels: new Map<string, unknown>(), searched: [] as string[] }))
vi.mock("@/lib/artist-identity/musicbrainz", () => ({
  lookupArtistMbid: async (name: string) => (mb.searched.push(name), mb.search.get(name) ?? { ok: true, value: null }),
  lookupArtistExternalIds: async (mbid: string) => mb.rels.get(mbid) ?? { ok: true, value: { spotifyId: null } },
}))

const DAY = 86_400_000
const ids = (spotifyId: string | null = null): MbExternalIds => ({ spotifyId })
const ok = <T>(value: T): MbResult<T> => ({ ok: true, value })
const TRANSIENT = { ok: false, transient: true }

let u: U
beforeEach(async () => {
  u = await newUser()
  await quietBystander(u)
  mb.search.clear()
  mb.rels.clear()
  mb.searched = []
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "warn").mockImplementation(() => {})
})
afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

const name = (key: string) => `${u.tag}-${key}`
/** Artists the job will reach: saved by the user, so they come first however many others are waiting. */
async function artist(key: string, extra: Record<string, unknown> = {}) {
  const id = (u.ids[key] = crypto.randomUUID())
  const { error } = await admin.from("artists").insert({ id, name: name(key), name_lower: name(key), genres: ["indie"], popularity: 30, ...extra })
  if (error) throw new Error(error.message)
  return id
}
async function saved(...keys: string[]) {
  const { error } = await admin.from("saves").insert(keys.map((key) => ({ user_id: u.id, artist_id: u.ids[key], artist_name: name(key) })))
  if (error) throw new Error(error.message)
}
const row = async (key: string) => (await admin.from("artists").select("*").eq("id", u.ids[key]).single()).data!
/** An artist that already holds an id, and is not due itself. */
const holder = (key: string, ids: Record<string, string>) => artist(key, { ...ids, mbid_attempted_at: new Date().toISOString() })
const run = () => call(GET, "GET", "/api/cron/mb-backfill")
/** Days since the row was stamped. */
const age = async (key: string) => (Date.now() - Date.parse((await row(key)).mbid_attempted_at)) / DAY

it("a transient MB failure is retried after ~1 day, not 14; a genuine no-match waits the full interval", async () => {
  for (const key of ["down", "nobody", "halfDown"]) await artist(key)
  await saved("down", "nobody", "halfDown")
  mb.search.set(name("down"), TRANSIENT)
  mb.search.set(name("nobody"), ok(null))
  mb.search.set(name("halfDown"), ok(`mb-${u.tag}-c`))
  mb.rels.set(`mb-${u.tag}-c`, TRANSIENT)

  expect((await run()).body).toMatchObject({ transient: 2 })

  expect(await age("down")).toBeGreaterThan(12.9) // re-queued once 14 days have "passed": tomorrow
  expect(await age("nobody")).toBeLessThan(0.1) // definitive no-match: stamped now → 14 days
  expect(await age("halfDown")).toBeGreaterThan(12.9)
  expect(await row("halfDown")).toMatchObject({ mbid: `mb-${u.tag}-c`, spotify_id: null }) // kept; the retry reuses it
})

it("a row that already has an mbid reuses it for url-rels and never re-searches by name", async () => {
  await artist("homonym", { mbid: `mb-${u.tag}-real` })
  await saved("homonym")
  mb.search.set(name("homonym"), ok(`mb-${u.tag}-other`))
  mb.rels.set(`mb-${u.tag}-real`, ok(ids(`sp${u.tag}`)))

  await run()

  expect(mb.searched).not.toContain(name("homonym"))
  expect(await row("homonym")).toMatchObject({ mbid: `mb-${u.tag}-real`, spotify_id: `sp${u.tag}` })
})

it("an mbid another artist holds is not written, but the spotify_id and the stamp are kept", async () => {
  await holder("holder", { mbid: `mb-${u.tag}-held` })
  await artist("dup")
  await saved("dup")
  mb.search.set(name("dup"), ok(`mb-${u.tag}-held`))
  mb.rels.set(`mb-${u.tag}-held`, ok(ids(`sp${u.tag}`)))

  expect((await run()).body).toMatchObject({ conflicts: 1 })

  expect(await row("dup")).toMatchObject({ mbid: null, spotify_id: `sp${u.tag}` })
  expect(await age("dup")).toBeLessThan(0.1)
})

it("a spotify_id another artist holds is not written, but the mbid and the stamp are kept", async () => {
  await holder("holder", { spotify_id: `sp${u.tag}` })
  await artist("dup")
  await saved("dup")
  mb.search.set(name("dup"), ok(`mb-${u.tag}-new`))
  mb.rels.set(`mb-${u.tag}-new`, ok(ids(`sp${u.tag}`)))

  await run()

  expect(await row("dup")).toMatchObject({ mbid: `mb-${u.tag}-new`, spotify_id: null })
  expect(await age("dup")).toBeLessThan(0.1)
})

it("when both ids are held by others, only the stamp is written, so the row does not come straight back", async () => {
  await holder("holderA", { mbid: `mb-${u.tag}-held` })
  await holder("holderB", { spotify_id: `sp${u.tag}` })
  await artist("dup")
  await saved("dup")
  mb.search.set(name("dup"), ok(`mb-${u.tag}-held`))
  mb.rels.set(`mb-${u.tag}-held`, ok(ids(`sp${u.tag}`)))

  await run()

  expect(await row("dup")).toMatchObject({ mbid: null, spotify_id: null })
  expect(await age("dup")).toBeLessThan(0.1)
})
