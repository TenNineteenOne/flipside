// The fake's failure shapes (#298) against the app's real adapters: each answer the fake can give in a bad hour
// must come out as the honest failure, not as "no results" and not as a hang. Runs the real fake-services.mjs
// on a free port and sends the adapters' fetches to it the way fakes/preload.mjs does.
import { spawn, type ChildProcess } from "node:child_process"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest"

let proc: ChildProcess
let fake = ""
const realFetch = globalThis.fetch

const control = (path: string, body?: unknown) =>
  realFetch(fake + path, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }).then((r) => r.json())
const state = () => control("/__state") as Promise<{ counts: Record<string, number>; modes: Record<string, unknown> }>

beforeAll(async () => {
  // Port 0: the fake binds a free port itself and prints it, so nothing races for it.
  proc = spawn("node", [fileURLToPath(new URL("./fake-services.mjs", import.meta.url)), "0"], { stdio: ["ignore", "pipe", "inherit"] })
  const port = await new Promise<number>((res, rej) => {
    const timer = setTimeout(() => rej(new Error("the fake did not report its port within 10 s")), 10_000)
    proc.once("exit", (code) => rej(new Error(`the fake exited at startup (code ${code})`)))
    proc.stdout!.on("data", (d: Buffer) => {
      const m = /fake services on (\d+)/.exec(String(d))
      if (m) { clearTimeout(timer); res(Number(m[1])) }
    })
  })
  fake = `http://127.0.0.1:${port}`
}, 15_000)
afterAll(() => { proc.kill() })

// Same rewrite as fakes/preload.mjs.
const toFake: typeof fetch = (input, init) => {
  const u = new URL(String(input))
  return realFetch(`${fake}/host/${u.hostname}${u.pathname}${u.search}`, init)
}

beforeEach(async () => {
  await control("/__reset", {})
  vi.resetModules() // a fresh breaker per test
  vi.stubGlobal("fetch", toFake)
})

it("Last.fm error inside an HTTP 200 is a failed call, never an empty answer", async () => {
  const { createLastfm } = await import("@/lib/lastfm")
  const { LastfmCallError } = await import("@/lib/lastfm/live")
  await control("/__mode", { lastfm: "error200" })
  const lfm = createLastfm({ apiKey: () => "k", fetch: toFake })
  const err = await lfm.similarArtists("Descendents").catch((e) => e)
  expect(err).toBeInstanceOf(LastfmCallError)
  expect(err.code).toBe(8)
  expect(await lfm.artistInfo("Descendents").catch((e) => e)).toBeInstanceOf(LastfmCallError)
})

it("iTunes 403 is a failed lookup (null), and five of them open the breaker so the sixth never reaches iTunes", async () => {
  const { searchTracksByArtist } = await import("@/lib/music-provider/itunes")
  await control("/__mode", { itunes: "403" })
  for (let i = 0; i < 5; i++) expect(await searchTracksByArtist("Fugazi")).toBeNull()
  expect((await state()).counts.itunes).toBe(5)
  expect(await searchTracksByArtist("Fugazi")).toBeNull()
  expect((await state()).counts.itunes).toBe(5)
})

it("Deezer quota error (code 4, HTTP 200) is a failed lookup (null) and opens the breaker after five", async () => {
  const { searchDeezerTracksByArtist } = await import("@/lib/music-provider/deezer")
  await control("/__mode", { deezer: "code4" })
  for (let i = 0; i < 5; i++) expect(await searchDeezerTracksByArtist("Fugazi")).toBeNull()
  expect((await state()).counts.deezer).toBe(5)
  expect(await searchDeezerTracksByArtist("Fugazi")).toBeNull()
  expect((await state()).counts.deezer).toBe(5)
})

it("a slow answer ends at the caller's timeout as a network failure, and the delay clears on reset", async () => {
  const { itunesFetch } = await import("@/lib/music-provider/itunes")
  const url = "https://itunes.apple.com/search?term=Fugazi&attribute="
  await control("/__mode", { delay: { itunes: 3000 } })
  const slow = await itunesFetch(url, 300)
  expect(slow).toMatchObject({ ok: false, reason: "network" })
  await control("/__reset", {})
  expect((await state()).modes.delay).toEqual({})
})
