// The small world every fake service answers from. Artist names are real, public artists (so the iTunes and
// Deezer recordings are real answers); Last.fm and stats.fm numbers (similar lists, listeners, tags, play
// counts) are SHAPED BY HAND from these rules, in the shapes of the real responses. No real person's data.
// Pure: no I/O, same output every time.

export const CLUSTERS = {
  IR: ["Built to Spill", "Pavement", "Modest Mouse", "The Walkmen", "Spoon", "Guided by Voices", "Sebadoh", "Death Cab for Cutie", "Superchunk", "Dinosaur Jr.", "Slint", "The Shins", "Cursive", "Archers of Loaf", "Neutral Milk Hotel", "Wilco"],
  SG: ["Slowdive", "Ride", "Lush", "My Bloody Valentine", "Cocteau Twins", "Beach House", "Mazzy Star", "Galaxie 500", "Chapterhouse", "The Jesus and Mary Chain", "Swervedriver", "Medicine", "Pale Saints", "A Place to Bury Strangers", "DIIV", "Alvvays"],
  FK: ["Fleet Foxes", "Bon Iver", "Iron & Wine", "Sufjan Stevens", "Joanna Newsom", "Vashti Bunyan", "Nick Drake", "Bert Jansch", "Mount Eerie", "Elliott Smith", "Gillian Welch", "Devendra Banhart", "Midlake", "Josh Ritter", "José González", "Damien Jurado"],
  PP: ["Descendents", "Hüsker Dü", "Bad Religion", "Minor Threat", "Fugazi", "Black Flag", "The Replacements", "Dead Kennedys", "Rancid", "Operation Ivy", "NOFX", "Propagandhi", "Jawbreaker", "Bikini Kill", "Titus Andronicus", "Against Me!"],
  MT: ["Mastodon", "Baroness", "Opeth", "Gojira", "Isis", "Neurosis", "Converge", "Pelican", "Cult of Luna", "Russian Circles", "Agalloch", "Intronaut", "Kylesa", "High on Fire", "Torche", "Electric Wizard"],
  EL: ["Boards of Canada", "Aphex Twin", "Autechre", "Four Tet", "Tycho", "Bonobo", "Jon Hopkins", "Floating Points", "Burial", "Caribou", "Plaid", "Squarepusher", "Mount Kimbie", "Nicolas Jaar", "Apparat", "Moderat", "Flying Lotus", "Jamie xx", "Kaytranada", "Amon Tobin", "Ulrich Schnauss", "Rival Consoles", "Lone", "Clark"],
  JZ: ["Miles Davis", "John Coltrane", "Bill Evans", "Thelonious Monk", "Charles Mingus", "Art Blakey", "Sonny Rollins", "Herbie Hancock", "Wayne Shorter", "Dave Brubeck", "Cannonball Adderley", "Lee Morgan", "Horace Silver", "Chet Baker", "Stan Getz", "Dexter Gordon"],
  SL: ["Sharon Jones & The Dap-Kings", "Curtis Mayfield", "Al Green", "Bill Withers", "Marvin Gaye", "Otis Redding", "Sly & The Family Stone", "The Meters", "Lee Fields", "Charles Bradley", "Aretha Franklin", "Isaac Hayes", "Gladys Knight & The Pips", "Bobby Womack", "Betty Davis", "Booker T. & the M.G.'s"],
  HH: ["Madvillain", "MF DOOM", "Black Star", "Mos Def", "Jurassic 5", "A Tribe Called Quest", "De La Soul", "Pharoahe Monch", "Blackalicious", "Aesop Rock", "El-P", "Atmosphere", "Brother Ali", "Sage Francis", "Del the Funky Homosapien", "Company Flow", "Madlib", "J Dilla", "Kendrick Lamar", "Run the Jewels", "Open Mike Eagle", "billy woods", "Danny Brown", "Little Simz"],
}
// No links between styles: each style is its own island, so what a seed, a save or a pass does to the Feed is easy
// to read (real Last.fm lists do bridge styles; the tests only rely on islands being islands).
// Filler islands: every tag lookup (the Feed's "far pool" and adjacent genres) answers from these, so random
// far picks never land in a style a journey is watching.
export const FILLERS = {
  AM: ["Brian Eno", "Harold Budd", "Stars of the Lid", "Tim Hecker", "William Basinski", "Grouper", "Eluvium", "Biosphere", "Loscil", "Fennesz", "Julianna Barwick", "Huerco S."],
  CL: ["Arvo Pärt", "Ludovico Einaudi", "Philip Glass", "Steve Reich", "Gavin Bryars", "Erik Satie", "Michael Nyman", "Kronos Quartet", "Nils Frahm", "Max Richter", "Ólafur Arnalds", "Dustin O'Halloran"],
  WD: ["Fela Kuti", "Tinariwen", "Habib Koité", "Toumani Diabaté", "Mulatu Astatke", "Hailu Mergia", "Orchestra Baobab", "Bombino", "Songhoy Blues", "Khruangbin", "Salif Keita", "Youssou N'Dour"],
}
Object.assign(CLUSTERS, FILLERS)
export const GENRE = { AM: "ambient", CL: "classical", WD: "world", IR: "indie rock", SG: "shoegaze", FK: "folk", PP: "punk", MT: "metal", EL: "electronic", JZ: "jazz", SL: "soul", HH: "hip hop" }

export const ARTISTS = Object.entries(CLUSTERS).flatMap(([cluster, names]) => names.map((name, i) => ({ name, cluster, i })))
export const byName = new Map(ARTISTS.map((a) => [a.name, a]))
export const clusterOf = (name) => byName.get(name)?.cluster ?? null

/** First-named artists of a joint credit, under their own name: Last.fm knows them, no list holds them. */
export const SOLO = { "Gladys Knight": "Gladys Knight & The Pips", "Sharon Jones": "Sharon Jones & The Dap-Kings" }

/** Every third-ish artist per cluster that iTunes "has nothing for" in this world, so those cards play from Deezer. */
export const itunesHasNothing = (name) => { const a = byName.get(name); return !!a && a.i % 5 === 3 }

const hash = (s) => { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0; return h }
/** Last.fm listener count: 40k to 60k, so every artist's popularity lands at 41-43 whatever its style (no style is favoured by fame). */
export const listeners = (name) => 40000 + (hash(name) % 20000)

/** Indie-rock member -> three artists of another style: the style a save or like of that member opens up. */
export const DONOR = { 3: "HH", 4: "JZ", 5: "SL", 6: "SG" }
const SATELLITES = Object.fromEntries(Object.entries(DONOR).map(([i, c]) => [i, [0, 1, 2].map((k) => CLUSTERS[c][(Number(i) * 2 + k) % 16])]))

export function similar(name) {
  const a = byName.get(name)
  if (!a) return null
  const own = CLUSTERS[a.cluster]
  const n = own.length
  const out = []
  for (let d = 1; d < n; d++) {
    const j = (a.i + (d % 2 ? (d + 1) / 2 : -d / 2) + n * 4) % n
    out.push({ name: own[j], match: Math.max(0.2, 1 - 0.05 * d) })
  }
  // Satellites: a few indie-rock artists lead somewhere else. Nobody else's list holds these names, so they reach a
// Feed only through a save or a like of that indie-rock artist. Their match is below every ring match, so a build
// reads them first, and its second hop then walks into the donor style. Members 3-6 were chosen because none of
// them is among the three furthest from members 0-2 (the three picks in the journeys), whose second hop would
// leak the satellites into a first Feed.
  if (a.cluster === "IR" && SATELLITES[a.i]) out.push(...SATELLITES[a.i].map((name) => ({ name, match: 0.15 })))
  return out
}

export const tagsOf = (name) => { const a = byName.get(name); return a ? [GENRE[a.cluster], "seen live"] : [] }

/** tag.gettopartists: any tag lists one of the filler islands (picked by the tag's hash), never a style a journey watches, unless the journey names a `cluster`. */
export function tagTop(tag, limit = 20, cluster) {
  const t = tag.toLowerCase().replace(/-/g, " ").trim()
  const names = CLUSTERS[cluster] ?? Object.values(FILLERS)[hash(t) % Object.keys(FILLERS).length]
  const off = hash(t + "!") % names.length
  return Array.from({ length: Math.min(limit, names.length) }, (_, i) => names[(i + off) % names.length])
}

export function search(q, limit = 10) {
  const s = q.toLowerCase().trim()
  return ARTISTS.filter((a) => a.name.toLowerCase().includes(s)).slice(0, limit).map((a) => a.name)
}

// History fixtures. Invented profile names. plays = lifetime, year = past 12 months, recent = past ~6 months.
export const PROFILES = {
  "fixture-streamer": {
    // current favourites: electronic. Old favourites: jazz (lots of lifetime plays, none this year).
    current: [["Boards of Canada", 40], ["Four Tet", 32], ["Bonobo", 25], ["Tycho", 20], ["Jon Hopkins", 14], ["Caribou", 12], ["Floating Points", 9], ["Mount Kimbie", 6]],
    // Five low-play artists (12 plays each, none this year) of the current style: only the listened-at-least-5-times exclusion can hide them.
    old: [["Miles Davis", 400], ["John Coltrane", 300], ["Plaid", 12], ["Squarepusher", 12], ["Autechre", 12], ["Burial", 12], ["Apparat", 12]],
  },
  "fixture-scrobbler": {
    current: [["Madvillain", 38], ["Aesop Rock", 30], ["El-P", 24], ["Atmosphere", 18], ["Blackalicious", 13], ["Brother Ali", 10], ["Sage Francis", 8], ["Company Flow", 6]],
    old: [["Curtis Mayfield", 350], ["Al Green", 260], ["MF DOOM", 12], ["Black Star", 12], ["Mos Def", 12], ["Jurassic 5", 12], ["De La Soul", 12]],
  },
  "fixture-soul": {
    // Knows "Gladys Knight" and "Sharon Jones" under their own names; the similar lists only have their joint credits (#290).
    // Nick Drake: a second style, so there are enough candidates and no curated starting artists from outside the world join.
    current: [["Curtis Mayfield", 38], ["Bill Withers", 30], ["Otis Redding", 24], ["Nick Drake", 20]],
    old: [["Charles Bradley", 12], ["Bobby Womack", 12], ["Gladys Knight", 12], ["Sharon Jones", 12]],
  },
}
export const profileRows = (user) => {
  const p = PROFILES[user]
  if (!p) return null
  return [
    ...p.current.map(([name, n]) => ({ name, plays: n * 3, year: n, recent: Math.ceil(n * 0.7) })),
    ...p.old.map(([name, n]) => ({ name, plays: n, year: 0, recent: 0 })),
  ]
}

// MusicBrainz, by hand: every world artist has a made-up MBID and a made-up Spotify id behind it (the app's
// onboarding resolves a picked artist through MusicBrainz's url-rels).
const hex = (name, n) => { let out = "", h = hash(name); while (out.length < n) { h = Math.imul(h ^ 0x9e3779b1, 2654435761) >>> 0; out += h.toString(16).padStart(8, "0") } return out.slice(0, n) }
export const mbid = (name) => { const h = hex(name, 32); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}` }
const B62 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
export const spotifyId = (name) => Array.from(hex(name, 22), (c) => B62[parseInt(c, 16) * 3 % 62]).join("")
export const byMbid = new Map(ARTISTS.map((a) => [mbid(a.name), a.name]))
