import { apiError } from "@/lib/errors"
import { withAuthedRoute } from "@/lib/api/with-authed-route"
import { fetchDeezerPreviewUrl } from "@/lib/music-provider/deezer"

const DEFAULT_TTL_MS = 10 * 60_000
const EXP_MARGIN_MS = 60_000
const MAX_ENTRIES = 500
// Deezer links expire after ~15 min; remember one for 10 so a replay doesn't refetch.
const cache = new Map<string, { url: string; until: number }>()

/** `exp` (unix seconds) from the URL's `hdnea=exp=…~acl=…` token, in ms; null when absent. */
export function tokenExpiryMs(raw: string): number | null {
  try {
    const m = /(?:^|~)exp=(\d+)/.exec(new URL(raw).searchParams.get("hdnea") ?? "")
    return m ? Number(m[1]) * 1000 : null
  } catch {
    return null
  }
}

const isDeezerCdn = (raw: string) => {
  try {
    const u = new URL(raw)
    return u.protocol === "https:" && u.hostname.endsWith(".dzcdn.net")
  } catch {
    return false
  }
}

/** Same-origin stable URL -> 302 to a fresh Deezer preview (#280). Session-gated by proxy.ts like every /api route. */
export const GET = withAuthedRoute(async (_ctx, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params
  if (!/^\d{1,20}$/.test(id)) return apiError("Invalid track ID", 400)

  const now = Date.now()
  let hit = cache.get(id)
  if (!hit || hit.until <= now) {
    const url = await fetchDeezerPreviewUrl(id)
    if (!url || !isDeezerCdn(url)) return apiError("No preview", 404)
    const exp = tokenExpiryMs(url)
    // Never past the token's expiry (minus a margin); 10 min when it carries none.
    const until = exp === null ? now + DEFAULT_TTL_MS : Math.min(now + DEFAULT_TTL_MS, exp - EXP_MARGIN_MS)
    hit = { url, until }
    if (until > now) {
      if (cache.size >= MAX_ENTRIES) cache.clear()
      cache.set(id, hit)
    }
  }
  const left = Math.max(0, Math.floor((hit.until - now) / 1000))
  return new Response(null, {
    status: 302,
    headers: { Location: hit.url, "Cache-Control": left < 30 ? "no-store" : `private, max-age=${left}` },
  })
})
