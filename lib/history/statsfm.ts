import { SourceError } from "@/lib/history/source-status"
import type { SourcePlays } from "@/lib/history/taste"

interface TopArtists {
  items?: Array<{
    /** Null when stats.fm has no imported history for the user. */
    streams?: number | null
    artist?: { name?: string; genres?: string[] }
  }>
}

const TIMEOUT_MS = 8000
/** The most one request returns. */
const LIMIT = 500

/** `lifetime`, or `months`: about the last six. */
async function topArtists(username: string, range: "lifetime" | "months"): Promise<NonNullable<TopArtists["items"]>> {
  const res = await fetch(
    `https://api.stats.fm/api/v1/users/${encodeURIComponent(username)}/top/artists?range=${range}&limit=${LIMIT}`,
    { signal: AbortSignal.timeout(TIMEOUT_MS) },
  )
  if (res.status === 404) throw new SourceError("not_found", "stats.fm user not found")
  if (res.status === 401 || res.status === 403) throw new SourceError("private", `stats.fm HTTP ${res.status}`)
  if (!res.ok) throw new Error(`Failed to fetch stats.fm top artists (HTTP ${res.status})`)
  const { items } = (await res.json()) as TopArtists
  if (!Array.isArray(items)) throw new Error("stats.fm answered without a list")
  return items
}

/**
 * The user's artists with lifetime and recent plays. Matched by name, not by the Spotify ids stats.fm
 * also sends: our artists are keyed by name, and an id would add a second row for each one (#168).
 */
export async function fetchStatsFmPlays(username: string): Promise<SourcePlays[]> {
  const [lifetime, months] = await Promise.all([
    topArtists(username, "lifetime"),
    // Lifetime alone still works, so failing twice here only costs the recent favourites until the next pull.
    topArtists(username, "months").catch(() => topArtists(username, "months")).catch(() => []),
  ])
  const byName = new Map<string, SourcePlays>()
  const note = (items: typeof lifetime, key: "plays" | "recent") => {
    for (const item of items) {
      const { artist, streams } = item ?? {}
      const name = typeof artist?.name === "string" ? artist.name.trim() : ""
      if (!name) continue
      const entry = byName.get(name) ?? { name, genres: artist?.genres ?? [] }
      if (typeof streams === "number" && streams > 0) entry[key] = Math.max(entry[key] ?? 0, Math.floor(streams))
      byName.set(name, entry)
    }
  }
  note(lifetime, "plays")
  note(months, "recent")
  // Someone past the lifetime list's 500 can still be a recent favourite.
  return [...byName.values()].map((a) => (a.plays === undefined && a.recent ? { ...a, plays: a.recent } : a))
}
