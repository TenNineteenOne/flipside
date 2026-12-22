/**
 * Seed picks on the real schema, through both routes that add them (onboarding and Settings): the 200 cap
 * (migration 0043's trigger, also when two tabs add at once), the roster's name rather than the browser's, and one
 * error mapping for both routes.
 */
import { randomUUID } from "node:crypto"
import { afterEach, describe, expect, it } from "vitest"
import { admin, call, cleanup, countingClient, kit, newUser, type U } from "@/lib/feed-queue/check-kit"
import { POST as onboard } from "@/app/api/onboarding/seeds/route"
import { GET as list, POST as add, DELETE as remove } from "@/app/api/settings/seed-artists/route"
import { readStart } from "@/lib/taste-signals/start"

afterEach(cleanup)

/** Roster artists `<tag>-<key>`, returned as key -> uuid. */
async function roster(u: U, keys: string[]): Promise<Record<string, string>> {
  const rows = keys.map((k) => ({ id: randomUUID(), name: `${u.tag}-${k}`, name_lower: `${u.tag}-${k}` }))
  for (let i = 0; i < rows.length; i += 200) {
    const { error } = await admin.from("artists").insert(rows.slice(i, i + 200))
    if (error) throw new Error(error.message)
  }
  return Object.fromEntries(rows.map((r, i) => [keys[i], r.id]))
}
const pick = (id: string, name = "whatever the browser sent") => ({ id, name, imageUrl: null })
const routes = {
  onboarding: (artists: unknown[]) => call(onboard, "POST", "/api/onboarding/seeds", { artists }),
  settings: (artists: unknown[]) => call(add, "POST", "/api/settings/seed-artists", { artists }),
}
const stored = async (u: U) => ((await admin.from("seed_artists").select("artist_id, name").eq("user_id", u.id)).data ?? [])

describe("the 200 cap", () => {
  it.each(Object.keys(routes) as (keyof typeof routes)[])("%s: an add past 200 is refused whole; re-sending a pick is not", async (route) => {
    const u = await newUser()
    const ids = await roster(u, Array.from({ length: 203 }, (_, i) => `a${i}`))
    const all = Object.values(ids)
    await admin.from("seed_artists").insert(all.slice(0, 198).map((id) => ({ user_id: u.id, artist_id: id, name: "x" })))
    const over = await routes[route](all.slice(198, 201).map((id) => pick(id)))
    expect(over).toEqual({ status: 400, body: { error: "Cannot exceed 200 seed artists" } })
    expect(await stored(u)).toHaveLength(198)
    expect((await routes[route](all.slice(195, 200).map((id) => pick(id)))).status).toBe(200)
    expect(await stored(u)).toHaveLength(200)
    // At the cap, the picks already there can still be sent again.
    expect((await routes[route](all.slice(0, 3).map((id) => pick(id)))).status).toBe(200)
  })

  it("two tabs adding the 200th pick at once: one wins, the other gets the cap's 400", async () => {
    const u = await newUser()
    const ids = await roster(u, Array.from({ length: 201 }, (_, i) => `a${i}`))
    const all = Object.values(ids)
    await admin.from("seed_artists").insert(all.slice(0, 199).map((id) => ({ user_id: u.id, artist_id: id, name: "x" })))
    let other: Awaited<ReturnType<typeof routes.settings>> | undefined
    kit.before({ table: "seed_artists", method: "POST" }, async () => (other = await routes.settings([pick(all[199])])))
    const mine = await routes.settings([pick(all[200])])
    expect([other?.status, mine]).toEqual([200, { status: 400, body: { error: "Cannot exceed 200 seed artists" } }])
    expect(await stored(u)).toHaveLength(200)
  })
})

describe("the name of a pick", () => {
  it.each(Object.keys(routes) as (keyof typeof routes)[])("%s stores and lists the roster's name, not the browser's", async (route) => {
    const u = await newUser()
    const ids = await roster(u, ["one", "two", "three"])
    expect((await routes[route](Object.values(ids).map((id) => pick(id, "Spoofed")))).status).toBe(200)
    expect((await stored(u)).map((r) => r.name).sort()).toEqual([`${u.tag}-one`, `${u.tag}-three`, `${u.tag}-two`])
    const listed = (await call(list, "GET", "/api/settings/seed-artists")).body as { artists: { name: string }[] }
    expect(listed.artists.map((a) => a.name).sort()).toEqual([`${u.tag}-one`, `${u.tag}-three`, `${u.tag}-two`])
  })

  it("a Feed build starts from the roster's name, also for a pick stored with another name", async () => {
    const u = await newUser()
    const ids = await roster(u, ["one"])
    await admin.from("seed_artists").insert({ user_id: u.id, artist_id: ids.one, name: "an old copy" })
    const none = Promise.resolve({ data: [], error: null })
    const start = await readStart(countingClient(), u.id, { thumbsUp: none, thumbsDown: none, saved: none } as never)
    expect(start.picks).toEqual([`${u.tag}-one`])
    const listed = (await call(list, "GET", "/api/settings/seed-artists")).body as { artists: { name: string }[] }
    expect(listed.artists.map((a) => a.name)).toEqual([`${u.tag}-one`])
  })
})

describe("errors", () => {
  it.each(Object.keys(routes) as (keyof typeof routes)[])("%s: an unknown artist is a 404, a failed write a 500", async (route) => {
    const u = await newUser()
    const ids = await roster(u, ["one", "two", "three"])
    const three = Object.values(ids).map((id) => pick(id))
    const ghost = pick("00000000-0000-4000-8000-000000000001")
    expect(await routes[route]([...three.slice(0, 2), ghost])).toEqual({ status: 404, body: { error: "Artist not found" } })
    kit.failing({ table: "seed_artists", method: "POST" })
    expect(await routes[route](three)).toEqual({ status: 500, body: { error: "An unexpected error occurred" } })
    expect(await stored(u)).toHaveLength(0)
  })

  it("removing a pick deletes only that one", async () => {
    const u = await newUser()
    const ids = await roster(u, ["one", "two"])
    await routes.settings(Object.values(ids).map((id) => pick(id)))
    expect((await call(remove, "DELETE", `/api/settings/seed-artists?id=${ids.one}`)).status).toBe(200)
    expect((await stored(u)).map((r) => r.artist_id)).toEqual([ids.two])
  })
})
