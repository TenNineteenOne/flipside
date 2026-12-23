// Records the REAL public iTunes and Deezer answers for every artist in world.mjs into recorded/*.json.
// Run by hand when the world changes:  node record.mjs   (resumes; skips what is already recorded).
// iTunes is rate-limited to about 15 requests a minute here (it refuses faster callers). No key, no account,
// no user data: these are public catalogue searches. Responses are trimmed to the fields the app reads.
import { readFileSync, writeFileSync, existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createRequire } from "node:module"
import { ARTISTS, itunesHasNothing } from "./world.mjs"

const dir = join(dirname(fileURLToPath(import.meta.url)), "recorded")
const load = (f) => (existsSync(join(dir, f)) ? JSON.parse(readFileSync(join(dir, f), "utf8")) : {})
const save = (f, o) => writeFileSync(join(dir, f), JSON.stringify(o) + "\n")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const fold = (s) => s.normalize("NFC").toLowerCase().trim()

const itunes = load("itunes.json")
const deezer = load("deezer.json")

async function getJson(url, isItunes) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(url, { headers: { "user-agent": "fixture-recorder" } })
    if (res.ok) return res.json()
    console.log(`  ${res.status} ${url}; waiting 70s`)
    await sleep(70000)
  }
  throw new Error("gave up on " + url)
}

const keep = (r) => ({ trackId: r.trackId, trackName: r.trackName, artistName: r.artistName, collectionName: r.collectionName, artworkUrl100: r.artworkUrl100, previewUrl: r.previewUrl, trackTimeMillis: r.trackTimeMillis })

async function recordItunes(name, attr) {
  const key = `${name}|${attr ?? ""}`
  if (itunes[key]) return itunes[key]
  const q = `https://itunes.apple.com/search?term=${encodeURIComponent(name)}&entity=song&country=US&limit=${attr ? 200 : 25}${attr ? "&attribute=artistTerm" : ""}`
  await sleep(4200)
  const body = await getJson(q, true)
  // Keep every exact-name result (the app only uses those) plus up to 3 others, so a miss still looks like a miss.
  const exact = body.results.filter((r) => fold(r.artistName ?? "") === fold(name))
  const rest = body.results.filter((r) => fold(r.artistName ?? "") !== fold(name)).slice(0, 3)
  itunes[key] = { resultCount: exact.length + rest.length, results: [...exact.slice(0, 12), ...rest].map(keep) }
  save("itunes.json", itunes)
  console.log(`itunes ${key}: ${exact.length} exact of ${body.results.length}`)
  return itunes[key]
}

async function get(path) {
  if (deezer[path]) return deezer[path]
  const body = await getJson(`https://api.deezer.com${path}`)
  deezer[path] = body
  return body
}

for (const { name } of ARTISTS) {
  if (!itunesHasNothing(name)) {
    const first = await recordItunes(name)
    const exact = first.results.some((r) => fold(r.artistName) === fold(name))
    if (!exact && !/\s/.test(name.trim())) await recordItunes(name, "artistTerm")
  }
  const s = await get(`/search/artist?q=${encodeURIComponent(name)}&limit=5`)
  const hit = (s.data ?? []).find((a) => a?.name && fold(a.name) === fold(name))
  if (hit) {
    const top = await get(`/artist/${hit.id}/top?limit=5`)
    top.data = (top.data ?? []).filter((t) => t.preview).map((t) => ({ id: t.id, title: t.title, preview: t.preview, duration: t.duration, album: { title: t.album?.title, cover_xl: t.album?.cover_xl, cover_big: t.album?.cover_big } }))
    for (const t of top.data.slice(0, 3)) {
      const tr = await get(`/track/${t.id}`)
      deezer[`/track/${t.id}`] = { id: tr.id, title: tr.title, preview: tr.preview, duration: tr.duration, album: { title: tr.album?.title, cover_xl: tr.album?.cover_xl, cover_big: tr.album?.cover_big } }
    }
    s.data = s.data.map((a) => ({ id: a.id, name: a.name }))
  } else if (s.data) s.data = s.data.map((a) => ({ id: a.id, name: a.name }))
  save("deezer.json", deezer)
}
// The names scripts/seed.cjs seeds with previews (it asks the fake, by artist, the way recordItunes(name, "artistTerm") records).
for (const name of createRequire(import.meta.url)("../scripts/seed.cjs").withPreviews) await recordItunes(name, "artistTerm")
console.log("done")
