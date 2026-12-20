import { apiError } from "@/lib/errors"
import { withAuthedRoute } from "@/lib/api/with-authed-route"
import { fetchDeezerPreviewUrl } from "@/lib/music-provider/deezer"

const TTL_MS = 10 * 60_000
const MAX_ENTRIES = 500
// Deezer links expire after ~15 min; remember one for 10 so a replay doesn't refetch.
const cache = new Map<string, { url: string; until: number }>()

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
    if (cache.size >= MAX_ENTRIES) cache.clear()
    hit = { url, until: now + TTL_MS }
    cache.set(id, hit)
  }
  return new Response(null, {
    status: 302,
    headers: { Location: hit.url, "Cache-Control": "private, max-age=600" },
  })
})
