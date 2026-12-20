import type { Track } from "./types"
import { runDeezer } from "@/lib/deezer-limit"
import { incDeezer } from "@/lib/metrics/api-call-counter"
import { PreviewSourceBreaker } from "@/lib/preview-source-breaker"

const BASE = "https://api.deezer.com"

/** Separate from iTunes: one source being down must not blank the other. */
const deezerBreaker = new PreviewSourceBreaker({ failureThreshold: 5, cooldownMs: 60_000 })

interface DeezerTrack {
  id: number
  title?: string
  preview?: string | null
  duration?: number
  album?: { title?: string; cover_xl?: string | null; cover_big?: string | null }
}

/**
 * One Deezer GET. Deezer reports errors (quota is code 4) as HTTP 200 with a
 * JSON `error` object, so any `error` body counts as failure. Null on any
 * failure, including an open breaker. Never throws.
 */
async function deezerGet<T>(path: string, timeoutMs = 8000): Promise<T | null> {
  if (!deezerBreaker.canRequest()) return null
  return runDeezer(async () => {
    incDeezer()
    try {
      const res = await fetch(`${BASE}${path}`, { signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) {
        if (res.status === 403 || res.status === 429) deezerBreaker.recordFailure()
        return null
      }
      const body = (await res.json()) as T & { error?: unknown }
      if (!body || typeof body !== "object" || body.error) {
        deezerBreaker.recordFailure()
        return null
      }
      deezerBreaker.recordSuccess()
      return body
    } catch {
      deezerBreaker.recordFailure()
      return null
    }
  })
}

const fold = (s: string) => s.normalize("NFC").toLowerCase().trim()

/** The stable same-origin URL for a Deezer track; the route behind it fetches a fresh token link. */
export const deezerProxyUrl = (trackId: string | number) => `/api/preview/deezer/${trackId}`

/**
 * Top tracks with a 30 s preview for an artist, by exact (folded) name match.
 * `[]` = definitive none, `null` = failure. Preview URLs are NOT stored: Deezer's
 * carry an expiring token, so each track gets the proxy URL instead.
 */
export async function searchDeezerTracksByArtist(name: string, limit = 5): Promise<Track[] | null> {
  const search = await deezerGet<{ data?: Array<{ id: number; name: string }> }>(
    `/search/artist?q=${encodeURIComponent(name)}&limit=5`,
  )
  if (!search) return null
  const target = fold(name)
  const artist = (search.data ?? []).find((a) => a?.name && fold(a.name) === target)
  if (!artist) return []

  const top = await deezerGet<{ data?: DeezerTrack[] }>(`/artist/${artist.id}/top?limit=${limit}`)
  if (!top) return null
  return (top.data ?? [])
    .filter((t) => t?.id && t.preview)
    .slice(0, limit)
    .map((t) => ({
      id: String(t.id),
      spotifyTrackId: null,
      name: t.title ?? "",
      previewUrl: deezerProxyUrl(t.id),
      durationMs: (t.duration ?? 0) * 1000,
      albumName: t.album?.title ?? "",
      albumImageUrl: t.album?.cover_xl ?? t.album?.cover_big ?? null,
      source: "deezer" as const,
    }))
}

/** Fresh signed preview URL for a track id (used by the proxy route). Null on failure or none. */
export async function fetchDeezerPreviewUrl(trackId: string): Promise<string | null> {
  const t = await deezerGet<DeezerTrack>(`/track/${trackId}`)
  return t?.preview || null
}
