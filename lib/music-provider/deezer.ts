import type { Track } from "./types"
import { incDeezer } from "@/lib/metrics/api-call-counter"
import { createOutbound } from "@/lib/outbound-call"

const BASE = "https://api.deezer.com"

/** Own breaker, separate from iTunes: one source being down must not blank the other. 4 in flight, 100 ms apart. */
const deezer = createOutbound({
  maxConcurrency: 4,
  minIntervalMs: 100,
  looseSpacing: true,
  breaker: { failureThreshold: 5, cooldownMs: 60_000 },
  count: incDeezer,
})

interface DeezerTrack {
  id: number
  title?: string
  preview?: string | null
  duration?: number
  album?: { title?: string; cover_xl?: string | null; cover_big?: string | null }
}

type DeezerGet<T> = { ok: true; data: T } | { ok: false; noData: boolean }

/**
 * One Deezer GET. Deezer reports errors as HTTP 200 with a JSON `error`
 * object. Code 800 is its "no data" answer (e.g. /track/1): a definitive
 * miss, NOT a source failure. Only quota (code 4) and HTTP, network and
 * parse failures trip the breaker; other error bodies fail the call without
 * counting. `gateOnly` (playback) keeps the limiter but bypasses the breaker
 * and the call counter, so a quota-tripped breaker never blocks a play.
 * Never throws.
 */
async function deezerGet<T>(path: string, { gateOnly = false, timeoutMs = 8000 } = {}): Promise<DeezerGet<T>> {
  return deezer.run<DeezerGet<T>>(async (breaker) => {
    try {
      const res = await fetch(`${BASE}${path}`, { signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) {
        breaker.failure()
        return { ok: false, noData: false }
      }
      const body = (await res.json()) as (T & { error?: { code?: number } }) | null
      if (!body || typeof body !== "object") {
        breaker.failure()
        return { ok: false, noData: false }
      }
      if (body.error) {
        const code = body.error.code
        if (code === 800) return { ok: false, noData: true }
        if (code === 4) breaker.failure() // quota; the only code confirmed as a rate limit
        return { ok: false, noData: false }
      }
      breaker.success()
      return { ok: true, data: body }
    } catch {
      breaker.failure()
      return { ok: false, noData: false }
    }
  }, { gateOnly, ifOpen: () => ({ ok: false, noData: false }) })
}

const fold = (s: string) => s.normalize("NFC").toLowerCase().trim()
/** Accents removed too ("Górecki" = "Gorecki"). Letters that don't decompose (ø, ł, ß) stay as they are, so "Bjørk" is not "Bjork". */
const foldAccents = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC").toLowerCase().trim()

/** The stable same-origin URL for a Deezer track; the route behind it fetches a fresh token link. */
export const deezerProxyUrl = (trackId: string | number) => `/api/preview/deezer/${trackId}`

/**
 * Top tracks with a 30 s preview for an artist, by name: an exact (folded) match wins, else one that differs only by accents.
 * `[]` = definitive none, `null` = failure. Preview URLs are NOT stored: Deezer's
 * carry an expiring token, so each track gets the proxy URL instead.
 */
export async function searchDeezerTracksByArtist(name: string, limit = 5): Promise<Track[] | null> {
  const search = await deezerGet<{ data?: Array<{ id: number; name: string }> }>(
    `/search/artist?q=${encodeURIComponent(name)}&limit=5`,
  )
  if (!search.ok) return search.noData ? [] : null
  const named = (search.data.data ?? []).filter((a) => a?.name)
  const target = fold(name)
  const plain = foldAccents(name)
  const artist = named.find((a) => fold(a.name) === target) ?? named.find((a) => foldAccents(a.name) === plain)
  if (!artist) return []

  const top = await deezerGet<{ data?: DeezerTrack[] }>(`/artist/${artist.id}/top?limit=${limit}`)
  if (!top.ok) return top.noData ? [] : null
  return (top.data.data ?? [])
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
  const t = await deezerGet<DeezerTrack>(`/track/${trackId}`, { gateOnly: true })
  return t.ok ? t.data.preview || null : null
}
