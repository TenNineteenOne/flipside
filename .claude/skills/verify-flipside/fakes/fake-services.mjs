// A local stand-in for Last.fm, stats.fm, iTunes and Deezer, for the verify stack only.
//   node fake-services.mjs <port>   (0 = any free port; the first line printed names it)
// iTunes and Deezer answer from real recordings (recorded/*.json, made by record.mjs). Last.fm and stats.fm
// answer in the real response shapes from the hand-made world in world.mjs. Anything it cannot answer is
// refused with HTTP 599 and listed at GET /__unknown, so a request outside the recorded world is never
// quietly answered and never reaches the internet.
//   GET  /__state              counts per service, current modes, unknown requests
//   POST /__mode {service:mode}  itunes: ok|429|403|down   lastfm: ok|down|error200   deezer: ok|down|code4   statsfm: ok|down
//                                delay: {service: ms} adds that much to every answer of the service ({} clears it)
//   Failure shapes (#298): lastfm error200 = HTTP 200 with an error body (error 8); itunes 403 = IP block;
//   deezer code4 = HTTP 200 with the quota error body, which is how Deezer says "too many requests".
//   POST /__reset              modes back to ok, counts and the unknown and stand-in lists cleared
import { createServer } from "node:http"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { ARTISTS, byMbid, byName, GENRE, itunesHasNothing, listeners, mbid, profileRows, search, similar, SOLO, spotifyId, tagsOf, tagTop } from "./world.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const itunes = JSON.parse(readFileSync(join(here, "recorded/itunes.json"), "utf8"))
const deezer = JSON.parse(readFileSync(join(here, "recorded/deezer.json"), "utf8"))
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082", "hex")
const port = Number(process.argv[2] ?? 54340)
// A little latency so request order and overlap behave like a network, far less than the real services.
const LATENCY = { lastfm: 100, itunes: 250, deezer: 150, statsfm: 100, musicbrainz: 100 }

const HOSTS = { "ws.audioscrobbler.com": "lastfm", "api.stats.fm": "statsfm", "itunes.apple.com": "itunes", "api.deezer.com": "deezer", "musicbrainz.org": "musicbrainz" }
let modes, counts, unknown, standIns
const reset = () => { modes = { itunes: "ok", lastfm: "ok", deezer: "ok", statsfm: "ok", musicbrainz: "ok", delay: {} }; counts = { itunes: 0, lastfm: 0, deezer: 0, statsfm: 0, musicbrainz: 0 }; unknown = []; standIns = [] }
reset()

const json = (res, status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)) }
const refuse = (res, what) => { unknown.push(what); console.log("[fake] UNKNOWN", what); json(res, 599, { error: "not in the fake world", what }) }
const fold = (s) => s.normalize("NFC").toLowerCase().trim()

// Every artist in the world must have a playable Deezer recording: with iTunes refusing everything (429) a card
// without one is dropped and the Feed comes up short (#298). Run `node record.mjs` after adding artists; use a
// name Deezer spells the same way (the app matches names exactly, accents included).
{
  const missing = ARTISTS.filter(({ name }) => {
    const hit = deezer[`/search/artist?q=${encodeURIComponent(name)}&limit=5`]?.data?.find((x) => fold(x.name ?? "") === fold(name))
    return !hit || !deezer[`/artist/${hit.id}/top?limit=5`]?.data?.some((t) => t.preview)
  })
  if (missing.length) throw new Error(`world artists without a Deezer recording: ${missing.map((m) => m.name).join(", ")}`)
}

function lastfm(q, res) {
  if (!q.get("api_key")) return json(res, 403, { error: 10, message: "Invalid API key" })
  const method = q.get("method")
  const artist = q.get("artist")
  if (method === "tag.gettopartists") return json(res, 200, { topartists: { artist: tagTop(q.get("tag") ?? "", Number(q.get("limit") ?? 20), modes[`tag:${q.get("tag")}`]).map((name) => ({ name })) } })
  if (method === "artist.search") {
    return json(res, 200, { results: { artistmatches: { artist: search(artist ?? "", Number(q.get("limit") ?? 10)).map((name) => ({ name, mbid: "", listeners: String(listeners(name)), image: [] })) } } })
  }
  if (method === "artist.getSimilar" || method === "artist.getInfo") {
    let a = byName.get(SOLO[artist] ?? artist) ?? ARTISTS.find((x) => fold(x.name) === fold(artist ?? ""))
    if (!a) {
      // An artist outside the world (the older journeys' curated cold-start seeds): a stand-in's neighbours, and it is listed
      // so the promise journeys, which stay inside the world, can insist the list is empty.
      standIns.push(`lastfm ${method} artist=${artist}`)
      a = ARTISTS[[...(artist ?? "")].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7) % ARTISTS.length]
    }
    if (method === "artist.getSimilar") return json(res, 200, { similarartists: { artist: similar(a.name).map((s) => ({ name: s.name, match: s.match.toFixed(3) })) } })
    return json(res, 200, { artist: { name: SOLO[artist] ? artist : a.name, stats: { listeners: String(listeners(a.name)) }, tags: { tag: tagsOf(a.name).map((name) => ({ name })) } } })
  }
  if (method === "user.getTopArtists" || method === "user.getRecentTracks") {
    const rows = profileRows(q.get("user") ?? "")
    if (!rows) return json(res, 404, { error: 6, message: "User not found" })
    if (method === "user.getRecentTracks") {
      const track = rows.filter((r) => r.recent).flatMap((r) => Array.from({ length: Math.min(r.recent, 6) }, () => ({ artist: { "#text": r.name } })))
      return json(res, 200, { recenttracks: { track } })
    }
    const period = q.get("period")
    const key = period === "6month" ? "recent" : period === "12month" ? "year" : "plays"
    const page = Number(q.get("page") ?? 1)
    const list = rows.filter((r) => r[key] > 0).sort((a, b) => b[key] - a[key]).map((r) => ({ name: r.name, playcount: String(r[key]) }))
    return json(res, 200, { topartists: { artist: page === 1 ? list : [] } })
  }
  refuse(res, `lastfm method=${method}`)
}

function statsfm(url, res) {
  const m = /^\/api\/v1\/users\/([^/]+)\/top\/artists$/.exec(url.pathname)
  if (!m) return refuse(res, `statsfm ${url.pathname}`)
  const rows = profileRows(decodeURIComponent(m[1]))
  if (!rows) return json(res, 404, { message: "user not found" })
  const q = url.searchParams
  const key = q.get("range") === "months" ? "recent" : q.get("after") ? "year" : "plays"
  const items = Number(q.get("offset") ?? 0) > 0 ? [] : rows.filter((r) => r[key] > 0).sort((a, b) => b[key] - a[key]).map((r) => ({
    streams: r[key], artist: { name: r.name, genres: [GENRE[byName.get(r.name)?.cluster] ?? "music"] },
  }))
  json(res, 200, { items })
}

function musicbrainz(url, res) {
  const rel = /^\/ws\/2\/artist\/([0-9a-f-]{36})$/.exec(url.pathname)
  if (rel) {
    const name = byMbid.get(rel[1])
    if (!name) return refuse(res, `musicbrainz ${url.pathname}`)
    return json(res, 200, { id: rel[1], name, relations: [{ type: "streaming", url: { resource: `https://open.spotify.com/artist/${spotifyId(name)}` } }] })
  }
  if (url.pathname === "/ws/2/artist/") {
    const m = /artist:"(.*)"/.exec(url.searchParams.get("query") ?? "")
    const name = m && m[1].replace(/\\(.)/g, "$1")
    const a = name && ARTISTS.find((x) => fold(x.name) === fold(name))
    if (!a) return refuse(res, `musicbrainz search ${url.searchParams.get("query")}`)
    return json(res, 200, { artists: [{ id: mbid(a.name), name: a.name, score: 100 }] })
  }
  refuse(res, `musicbrainz ${url.pathname}`)
}

function itunesAnswer(url, res) {
  if (url.pathname !== "/search") return refuse(res, `itunes ${url.pathname}`)
  const term = url.searchParams.get("term") ?? ""
  const attr = url.searchParams.get("attribute") ?? ""
  const a = byName.get(term)
  if (a && itunesHasNothing(term)) return json(res, 200, { resultCount: 0, results: [] })
  const hit = itunes[`${term}|${attr}`]
  if (!hit) return refuse(res, `itunes term=${term} attribute=${attr}`)
  json(res, 200, hit)
}

function deezerAnswer(url, res) {
  const path = url.pathname
  const search = url.searchParams
  const key = path === "/search/artist" ? `/search/artist?q=${encodeURIComponent(search.get("q") ?? "")}&limit=5` : /^\/artist\/\d+\/top$/.test(path) ? `${path}?limit=5` : path
  const raw = deezer[key]
  if (!raw) return refuse(res, `deezer ${path}${url.search}`)
  // Recorded preview links expired minutes after the recording; a real answer carries a token ~15 min ahead, so the app's link cache path runs.
  const hit = JSON.parse(JSON.stringify(raw).replace(/exp=\d+/g, `exp=${Math.floor(Date.now() / 1000) + 900}`))
  if (/\/top$/.test(path)) return json(res, 200, { ...hit, data: hit.data.slice(0, Number(search.get("limit") ?? 5)) })
  json(res, 200, hit)
}

createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://fake")
  if (url.pathname === "/__state") return json(res, 200, { modes, counts, unknown, standIns })
  if (url.pathname === "/__reset") { reset(); return json(res, 200, { ok: true }) }
  if (url.pathname === "/__mode") {
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => { Object.assign(modes, JSON.parse(body || "{}")); json(res, 200, modes) })
    return
  }
  const h = /^\/host\/([^/]+)(\/.*)$/.exec(url.pathname)
  // Artwork hosts (the app fetches covers to pick a colour): a blank picture, whatever the path.
  if (h && /(^|\.)(mzstatic\.com|dzcdn\.net)$/.test(h[1]) && /\.(jpg|jpeg|png)$/i.test(h[2])) {
    counts.artwork = (counts.artwork ?? 0) + 1
    res.writeHead(200, { "content-type": "image/png" }); return res.end(PNG)
  }
  const service = h && HOSTS[h[1]]
  if (!service) return refuse(res, `${req.method} ${url.pathname.replace(/^\/host\//, "")}`)
  const rest = h[2]
  counts[service]++
  setTimeout(() => {
    const mode = modes[service]
    if (mode === "429") return json(res, 429, { error: "rate limited (fake)" })
    if (mode === "403") return json(res, 403, { error: "blocked (fake)" })
    if (mode === "error200") return json(res, 200, { error: 8, message: "Operation failed - Most likely the backend service failed. Please try again." })
    if (mode === "code4") return json(res, 200, { error: { type: "Exception", message: "Quota limit exceeded", code: 4 } })
    if (mode === "down") return json(res, 500, { error: "service down (fake)" })
    const target = new URL(rest + url.search, "http://fake")
    if (service === "lastfm") return lastfm(target.searchParams, res)
    if (service === "statsfm") return statsfm(target, res)
    if (service === "musicbrainz") return musicbrainz(target, res)
    if (service === "itunes") return itunesAnswer(target, res)
    return deezerAnswer(target, res)
  }, LATENCY[service] + (modes.delay[service] ?? 0))
}).listen(port, "127.0.0.1", function () { console.log(`fake services on ${this.address().port}`) }) // port 0: the OS picks one, and this line says which
