import { headers } from "next/headers"
import { FeedClient } from "@/components/feed/feed-client"
import { guessFeedLayout } from "@/lib/feed/layout-guess"
import { previewArtists, previewChallenge, realisticArtists } from "@/lib/dev-preview/fixtures"

/**
 * The production feed exactly as app/(app)/feed/page.tsx renders it, with fixture artists.
 * `?start=N` starts with only the first N (the fetch stub then serves the rest in batches).
 * `?real=1` swaps in rows shaped like real data (popularity 0, long hyphenated genres);
 * `?n=N` repeats the fixtures up to N artists (e.g. 40 or 80) to stress the header strip.
 * The weekly challenge strip shows "like 5 artists this week" at 2/5; `?challenge=done` shows it completed, `?challenge=none` hides it.
 * The playlist strip shows before a first send; `?playlist=sent` shows Update playlist, `?playlist=none` hides it.
 */
export default async function FeedPreview({ searchParams }: { searchParams: Promise<{ start?: string; real?: string; n?: string; challenge?: string; playlist?: string }> }) {
  const { start, real, n: count, challenge, playlist } = await searchParams
  const base = realisticArtists(real === "1", Number(count) || 0)
  const n = start === undefined ? base.length : Math.max(1, Number(start) || 1)
  return (
    <FeedClient
      recommendations={start === undefined ? base : previewArtists.slice(0, n)}
      musicPlatform="spotify"
      initialLayout={guessFeedLayout(await headers())}
      playlist={playlist === "none" ? null : playlist === "sent" ? { url: "https://open.spotify.com/playlist/preview", weekly: true, updatedAt: "2026-12-18T12:00:00.000Z", changed: true, artistIds: [], updatesLeft: 5 } : { url: null, weekly: false, updatedAt: null, changed: true, artistIds: [], updatesLeft: 5 }}
      challengePromise={Promise.resolve(
        challenge === "none" ? null : { ...previewChallenge, ...(challenge === "done" && { progress: 5, completed: true }) },
      )}
    />
  )
}
