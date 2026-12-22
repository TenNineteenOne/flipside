/**
 * The Flipside Spotify account: the one account that owns every user's playlist.
 * Users never connect Spotify. The grant is made by scripts/connect-spotify-owner.ts
 * and lasts 180 days (a Spotify limit; refreshing does not extend it).
 */
import type { SupabaseClient } from "@supabase/supabase-js"
import { decryptUsername, encryptUsername } from "@/lib/crypto/username"

export const SPOTIFY_TOKEN_URL = "https://accounts.spotify.com/api/token"
/** The grant has its own key, so losing or changing the username key cannot break it. */
export const GRANT_KEY = "SPOTIFY_GRANT_KEY"
const API = "https://api.spotify.com/v1"
const TIMEOUT_MS = 10_000
const MAX_TRIES = 4
/** A longer Retry-After than this is not worth holding the request open for. */
const MAX_WAIT_S = 10

/** grant: reconnect needed. busy: rate limit or quota. api: anything else Spotify answered or a network failure. */
export class SpotifyError extends Error {
  constructor(readonly kind: "grant" | "busy" | "api", message: string, readonly status?: number) {
    super(message)
    this.name = "SpotifyError"
  }
}

/** FLIPSIDE_SPOTIFY_ACCOUNT_ID is new with this feature, so a leftover SPOTIFY_CLIENT_ID alone does not switch it on. */
export function isPlaylistConfigured(): boolean {
  return !!(process.env.SPOTIFY_CLIENT_ID && process.env.FLIPSIDE_SPOTIFY_ACCOUNT_ID && process.env[GRANT_KEY])
}

interface GrantRow {
  account_id: string
  refresh_token: string
  access_token: string | null
  access_expires_at: string | null
}

async function readGrant(supabase: SupabaseClient, clientId: string): Promise<GrantRow> {
  const { data, error } = await supabase
    .from("spotify_owner_grant")
    .select("account_id, refresh_token, access_token, access_expires_at")
    .eq("client_id", clientId)
    .maybeSingle()
  if (error) throw new SpotifyError("grant", `grant read failed: ${error.message}`)
  if (!data) throw new SpotifyError("grant", "no Spotify grant: run scripts/connect-spotify-owner.ts")
  if (data.account_id !== process.env.FLIPSIDE_SPOTIFY_ACCOUNT_ID) {
    throw new SpotifyError("grant", "the stored grant is for a different Spotify account than FLIPSIDE_SPOTIFY_ACCOUNT_ID")
  }
  return data as GrantRow
}

function liveAccessToken(g: GrantRow): string | null {
  if (!g.access_token || !g.access_expires_at || Date.parse(g.access_expires_at) < Date.now() + 60_000) return null
  return decryptUsername(g.access_token, GRANT_KEY)
}

export async function getOwnerToken(supabase: SupabaseClient): Promise<string> {
  const clientId = process.env.SPOTIFY_CLIENT_ID
  if (!clientId) throw new SpotifyError("grant", "SPOTIFY_CLIENT_ID is not set")
  const grant = await readGrant(supabase, clientId)
  const live = liveAccessToken(grant)
  if (live) return live

  let res: Response
  try {
    res = await fetch(SPOTIFY_TOKEN_URL, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: decryptUsername(grant.refresh_token, GRANT_KEY)!,
        client_id: clientId,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (err) {
    throw new SpotifyError("api", `token refresh failed: ${err instanceof Error ? err.message : err}`)
  }
  if (!res.ok) {
    // Another request may have refreshed first, which kills the token we just sent.
    const now = await readGrant(supabase, clientId)
    const theirs = now.refresh_token !== grant.refresh_token || now.access_token !== grant.access_token ? liveAccessToken(now) : null
    if (theirs) return theirs
    throw new SpotifyError(res.status === 429 ? "busy" : res.status < 500 ? "grant" : "api", `token refresh answered ${res.status}`, res.status)
  }
  const t = (await res.json()) as { access_token: string; expires_in: number; refresh_token?: string }
  const { error } = await supabase
    .from("spotify_owner_grant")
    .update({
      access_token: encryptUsername(t.access_token, GRANT_KEY),
      access_expires_at: new Date(Date.now() + t.expires_in * 1000).toISOString(),
      ...(t.refresh_token ? { refresh_token: encryptUsername(t.refresh_token, GRANT_KEY) } : {}),
    })
    .eq("client_id", clientId)
    .eq("refresh_token", grant.refresh_token)
  // With a rotated token this loses the grant (the old one is dead), so say it loudly; this run can still go on.
  if (error) console.error(`[spotify] saving refreshed token failed rotated=${!!t.refresh_token} err="${error.message}"`)
  return t.access_token
}

/**
 * One Web API call as the Flipside account. Waits out short rate limits; never retries a spent quota.
 * `until` (epoch ms): the call never waits or runs past it, so a caller's time budget holds (#349).
 */
export async function spotifyApi<T>(token: string, method: string, path: string, body?: unknown, until?: number): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    let res: Response
    try {
      res = await fetch(`${API}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(until === undefined ? TIMEOUT_MS : Math.max(1, Math.min(TIMEOUT_MS, until - Date.now()))),
      })
    } catch (err) {
      throw new SpotifyError("api", `${method} failed: ${err instanceof Error ? err.message : err}`)
    }
    if (res.ok) return (await res.json().catch(() => ({}))) as T
    const text = await res.text().catch(() => "")
    if (res.status === 429) {
      const wait = Number(res.headers.get("retry-after") ?? 1)
      if (text.includes("QUOTA_EXCEEDED")) throw new SpotifyError("busy", `quota exceeded, retry after ${wait}s`, 429)
      if (attempt >= MAX_TRIES || !(wait <= MAX_WAIT_S) || (until !== undefined && Date.now() + wait * 1000 > until)) throw new SpotifyError("busy", `rate limited, retry after ${wait}s`, 429)
      await new Promise((r) => setTimeout(r, wait * 1000))
      continue
    }
    throw new SpotifyError(res.status === 401 ? "grant" : "api", `${method} ${path.split("?")[0]} answered ${res.status}: ${text.slice(0, 200)}`, res.status)
  }
}
