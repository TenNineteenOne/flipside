#!/usr/bin/env node
// VERIFICATION SCAFFOLDING. Seeds the throwaway DB with the rows the pages read, for journeys that
// only need existing data (there is no LASTFM_API_KEY here, so the engine cannot generate a feed).
// Run through `fv seed <username> [feed|history|saved|all]`. The account must already exist: create
// it through the real /sign-in page first. Re-running replaces that user's seeded rows.
//
// Shapes mirror what POST /api/recommendations/generate writes: artist_data is the app's Artist for the roster row
// plus its topTracks (`artistData` below; seed.test.ts checks it against ArtistIdentity's), and why.{sourceArtists,genres};
// feedback / seen_at / skip_at mirror rpc_record_feedback_v2 (migration 0036).
//
// Previews and artwork come from the fake iTunes (FV_FAKE_URL; the real answers recorded in fakes/recorded/itunes.json
// by fakes/record.mjs, which records every name below) and are written to ~/.cache/flipside-verify/itunes-cache.json for the journeys to read. An older entry there is never used as an answer, so every machine seeds the same.
// An artist the fake cannot answer for is seeded without tracks and reported; the Feed drops cards without a
// playable preview, exactly as in production. Nothing here reaches the internet.
const crypto = require("node:crypto")
const fs = require("node:fs")
const path = require("node:path")

const HOME = process.env.FLIPSIDE_VERIFY_HOME || path.join(require("node:os").homedir(), ".cache/flipside-verify")
const CACHE = path.join(HOME, "itunes-cache.json")

// name, genre, popularity. Six start with "The " so the onboarding search for "the " gets >= 5
// cache hits and never needs Last.fm (app/api/onboarding/search: CACHE_SUFFICIENT = 5).
const FEED = [
  ["The Beatles", "rock", 88], ["The Cure", "post-punk", 79], ["The Smiths", "indie", 78], ["The Clash", "punk", 74],
  ["The Kinks", "rock", 70], ["The National", "indie rock", 68], ["Radiohead", "alternative", 85], ["Portishead", "trip-hop", 66],
  ["Massive Attack", "trip-hop", 71], ["Talking Heads", "new wave", 76], ["Cocteau Twins", "dream pop", 62], ["Slowdive", "shoegaze", 64],
]
// History: name, genre, popularity, state
const HISTORY = [
  ["Joy Division", "post-punk", 72, "thumbs_up"], ["New Order", "new wave", 73, "thumbs_up"],
  ["Pixies", "alternative", 75, "thumbs_down"], ["Sonic Youth", "noise rock", 63, "thumbs_down"],
  ["Stereolab", "art pop", 55, "skip"], ["Broadcast", "art pop", 49, "skip"],
  ["Mogwai", "post-rock", 58, "dismissed"], ["Low", "slowcore", 50, "saved"],
]
const HISTORY_FILLER = 55 // seen-only rows named "Verify Filler NN", older than the above: page 2 for "Load more"
const SAVED = ["Low", "Radiohead", "Slowdive"] // Radiohead + Slowdive are also unrated Feed cards

async function itunes(name, cache) {
  const fake = process.env.FV_FAKE_URL
  if (!fake) throw new Error("FV_FAKE_URL is not set: seed answers previews from the fake iTunes (fv seed sets it)")
  try {
    const url = `${fake}/host/itunes.apple.com/search?term=${encodeURIComponent(name)}&entity=song&attribute=artistTerm&limit=5`
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) })
    if (!res.ok) throw new Error(`fake iTunes answered ${res.status}`)
    const json = await res.json()
    const tracks = (json.results || [])
      .filter((t) => t.previewUrl && (t.artistName || "").toLowerCase() === name.toLowerCase())
      .slice(0, 3)
      // Same fields as lib/music-provider/itunes.ts, including durationMs = the full track's length (not the preview's).
      .map((t) => ({
        id: String(t.trackId), spotifyTrackId: null, name: t.trackName, previewUrl: t.previewUrl,
        durationMs: t.trackTimeMillis ?? 0, albumName: t.collectionName || "",
        albumImageUrl: (t.artworkUrl100 || "").replace("100x100bb", "600x600bb") || null, source: "itunes",
      }))
    if (tracks.length) cache[name] = tracks
    return tracks
  } catch (e) {
    console.error(`iTunes lookup failed for ${name}: ${e.message}`)
    return []
  }
}

/** artist_data as the engine writes it: the Artist ArtistIdentity reads from the roster row, plus its previews. */
function artistData(row, topTracks) {
  return { id: row.id, spotifyId: row.spotify_id, name: row.name, genres: row.genres ?? [], imageUrl: row.image_url, popularity: row.popularity ?? 0, topTracks }
}

async function main() {
  const { Client } = require("pg")
  const [username, what = "all"] = process.argv.slice(2)
  const want = (k) => what === "all" || what === k
  const hash = crypto.createHmac("sha256", process.env.USERNAME_HMAC_SECRET).update(username.trim().toLowerCase()).digest("hex")
  const db = new Client({ host: "127.0.0.1", port: Number(process.env.FV_PG_PORT), user: "postgres", database: "postgres" })
  await db.connect()
  try {
    const u = await db.query("select id from users where username_hash = $1", [hash])
    if (!u.rows.length) throw new Error(`no account "${username}" in this run's database: create it through /sign-in first`)
    const userId = u.rows[0].id
    const cache = fs.existsSync(CACHE) ? JSON.parse(fs.readFileSync(CACHE, "utf8")) : {}

    // One artists row per name (the app's doorway also reuses the name_lower row).
    async function artist(name, genre, popularity, withTracks) {
      const tracks = withTracks ? await itunes(name, cache) : []
      const image = tracks[0]?.albumImageUrl ?? null
      let r = await db.query("select id, spotify_id from artists where name_lower = lower($1) order by created_at limit 1", [name])
      if (!r.rows.length) {
        r = await db.query(
          "insert into artists (name, name_lower, genres, popularity, image_url) values ($1, lower($1), $2, $3, $4) returning id, spotify_id",
          [name, [genre], popularity, image])
      }
      return artistData({ ...r.rows[0], name, genres: [genre], popularity, image_url: image }, tracks)
    }
    async function rec(a, score, seenAt, skipAt) {
      await db.query("delete from recommendation_cache where user_id = $1 and artist_id = $2", [userId, a.id])
      await db.query(
        `insert into recommendation_cache (user_id, artist_id, artist_data, score, why, source, seen_at, skip_at, expires_at)
         values ($1, $2, $3, $4, $5, 'verify-seed', $6, $7, now() + interval '7 days')`,
        [userId, a.id, JSON.stringify(a), score, JSON.stringify({ sourceArtists: ["Verify Seed"], genres: a.genres, friendBoost: [] }), seenAt, skipAt])
    }
    const report = []

    if (want("feed")) {
      let n = 0
      for (const [i, [name, genre, pop]] of FEED.entries()) {
        const a = await artist(name, genre, pop, true)
        await db.query("delete from feedback where user_id = $1 and artist_id = $2", [userId, a.id])
        await rec(a, 1 - i * 0.01, null, null)
        if (a.topTracks.length) n++
        else report.push(`WARNING no iTunes preview for ${name}: the Feed will drop this card`)
      }
      report.push(`feed: ${FEED.length} unseen rows, ${n} with playable previews`)
    }

    if (want("history")) {
      const all = [...HISTORY, ...Array.from({ length: HISTORY_FILLER }, (_, i) => [`Verify Filler ${String(i + 1).padStart(2, "0")}`, "filler", 0, "skip"])]
      for (const [i, [name, genre, pop, state]] of all.entries()) {
        const a = await artist(name, genre, pop, i < HISTORY.length)
        const seenAt = new Date(Date.now() - (i + 1) * 60_000).toISOString() // newest first, one minute apart
        await rec(a, 0.5, seenAt, state === "dismissed" ? seenAt : null)
        await db.query("delete from feedback where user_id = $1 and artist_id = $2", [userId, a.id])
        if (state === "thumbs_up" || state === "thumbs_down") {
          await db.query("insert into feedback (user_id, artist_id, signal) values ($1, $2, $3)", [userId, a.id, state])
        }
      }
      report.push(`history: ${HISTORY.length} named rows (2 liked, 2 passed, 2 skipped, 1 dismissed, 1 saved after the saved seed) + ${HISTORY_FILLER} filler`)
    }

    if (want("saved")) {
      await db.query("delete from saves where user_id = $1", [userId])
      for (const name of SAVED) {
        const r = await db.query("select id from artists where name_lower = lower($1) order by created_at limit 1", [name])
        if (!r.rows.length) { report.push(`WARNING saved: ${name} has no artists row yet (seed feed/history first)`); continue }
        await db.query("insert into saves (user_id, artist_id, artist_name) values ($1, $2, $3)", [userId, r.rows[0].id, name])
      }
      report.push(`saved: ${SAVED.join(", ")}`)
    }

    fs.writeFileSync(CACHE, JSON.stringify(cache))
    console.log(`user ${userId}\n${report.join("\n")}`)
    if (report.some((l) => l.startsWith("WARNING"))) process.exitCode = 3
  } finally {
    await db.end()
  }
}
if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1) })
module.exports = { artistData, withPreviews: [...FEED.map((f) => f[0]), ...HISTORY.map((h) => h[0])] }
